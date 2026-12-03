export type RangeChunkResult = {
  data: Uint8Array;
  size: number;
  mtime?: number;
};

type RangeChunkCacheOptions = {
  readChunk: (path: string, offset: number, length: number) => Promise<RangeChunkResult>;
  chunkBytes?: number;
  maxBytes?: number;
  readAhead?: number;
};

type FileMeta = {
  size: number;
  mtime?: number;
};

type CachedChunk = {
  path: string;
  data: Uint8Array;
  size: number;
};

const DEFAULT_CHUNK_BYTES = 512 * 1024;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_READ_AHEAD = 2;

const chunkKey = (path: string, index: number) => `${path}\0${index}`;

/**
 * Aligned-chunk LRU cache with in-flight deduplication and sequential read-ahead for
 * HTTP Range media reads over high-latency links.
 */
export class RangeChunkCache {
  readonly #readChunk: RangeChunkCacheOptions['readChunk'];
  readonly #chunkBytes: number;
  readonly #maxBytes: number;
  readonly #readAhead: number;
  readonly #chunks = new Map<string, CachedChunk>();
  readonly #inflight = new Map<string, Promise<RangeChunkResult>>();
  readonly #meta = new Map<string, FileMeta>();
  #totalBytes = 0;
  #generation = 0;

  constructor({
    readChunk,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    maxBytes = DEFAULT_MAX_BYTES,
    readAhead = DEFAULT_READ_AHEAD,
  }: RangeChunkCacheOptions) {
    this.#readChunk = readChunk;
    this.#chunkBytes = chunkBytes;
    this.#maxBytes = maxBytes;
    this.#readAhead = readAhead;
  }

  /** Reads the exact requested slice `[offset, min(size, offset + length))`, spanning multiple aligned chunks if needed. */
  async read(path: string, offset: number, length: number): Promise<RangeChunkResult> {
    if (length <= 0) {
      const known = this.#meta.get(path);
      return { data: new Uint8Array(0), size: known?.size ?? 0 };
    }
    const known = this.#meta.get(path);
    if (known && offset >= known.size) {
      return { data: new Uint8Array(0), size: known.size };
    }

    const firstIndex = Math.floor(offset / this.#chunkBytes);
    const firstChunk = await this.#getChunk(path, firstIndex);
    const size = firstChunk.size;
    if (offset >= size) {
      return { data: new Uint8Array(0), size };
    }

    const targetEnd = Math.min(size, offset + length);
    const lastIndex = Math.floor((targetEnd - 1) / this.#chunkBytes);

    // Skip speculative read-ahead on 1-2 byte probes (e.g. WebKit's initial `bytes=0-1`).
    if (length > 2) {
      this.#prefetch(path, lastIndex, size);
    }

    if (firstIndex === lastIndex) {
      const start = offset - firstIndex * this.#chunkBytes;
      const end = Math.min(firstChunk.data.byteLength, targetEnd - firstIndex * this.#chunkBytes);
      return { data: firstChunk.data.subarray(start, end), size };
    }

    const rest = await Promise.all(
      Array.from({ length: lastIndex - firstIndex }, (_, i) => this.#getChunk(path, firstIndex + 1 + i)),
    );
    const out = new Uint8Array(targetEnd - offset);
    let written = 0;
    for (let i = 0; i <= lastIndex - firstIndex; i++) {
      const chunk = i === 0 ? firstChunk : rest[i - 1];
      const chunkStart = (firstIndex + i) * this.#chunkBytes;
      const sliceStart = Math.max(0, offset - chunkStart);
      const sliceEnd = Math.min(chunk.data.byteLength, targetEnd - chunkStart);
      if (sliceEnd <= sliceStart) break;
      out.set(chunk.data.subarray(sliceStart, sliceEnd), written);
      written += sliceEnd - sliceStart;
    }
    return { data: written === out.byteLength ? out : out.subarray(0, written), size };
  }

  /** Keeps cached chunks when a reopened file still has the same size and mtime; otherwise evicts stale chunks. */
  syncFile(path: string, size: number, mtime?: number) {
    const prev = this.#meta.get(path);
    if (prev && (prev.size !== size || (prev.mtime != null && mtime != null && prev.mtime !== mtime))) {
      this.invalidate(path);
    }
    this.#meta.set(path, { size, mtime: mtime ?? prev?.mtime });
  }

  /** Drops all cached chunks, metadata, and in-flight entries for `path`. */
  invalidate(path: string) {
    this.#generation++;
    this.#meta.delete(path);
    const prefix = `${path}\0`;
    for (const key of this.#inflight.keys()) {
      if (key.startsWith(prefix)) this.#inflight.delete(key);
    }
    for (const [key, entry] of this.#chunks) {
      if (entry.path === path) {
        this.#chunks.delete(key);
        this.#totalBytes -= entry.data.byteLength;
      }
    }
  }

  /** Drops all cached chunks, metadata, and in-flight entries (e.g. when switching hosts). */
  clear() {
    this.#generation++;
    this.#chunks.clear();
    this.#inflight.clear();
    this.#meta.clear();
    this.#totalBytes = 0;
  }

  #getChunk(path: string, index: number): Promise<RangeChunkResult> {
    const key = chunkKey(path, index);
    const cached = this.#chunks.get(key);
    if (cached) {
      // Refresh LRU position.
      this.#chunks.delete(key);
      this.#chunks.set(key, cached);
      return Promise.resolve({ data: cached.data, size: cached.size });
    }

    const pending = this.#inflight.get(key);
    if (pending) return pending;

    const gen = this.#generation;
    const offset = index * this.#chunkBytes;
    const promise = this.#readChunk(path, offset, this.#chunkBytes)
      .then((result) => {
        if (gen !== this.#generation) return result;
        const prev = this.#meta.get(path);
        if (
          prev &&
          (prev.size !== result.size || (prev.mtime != null && result.mtime != null && prev.mtime !== result.mtime))
        ) {
          this.invalidate(path);
        }
        this.#meta.set(path, { size: result.size, mtime: result.mtime ?? prev?.mtime });
        if (result.data.byteLength > 0) {
          this.#put(key, { path, data: result.data, size: result.size });
        }
        return result;
      })
      .finally(() => {
        if (this.#inflight.get(key) === promise) {
          this.#inflight.delete(key);
        }
      });

    this.#inflight.set(key, promise);
    return promise;
  }

  #put(key: string, entry: CachedChunk) {
    const existing = this.#chunks.get(key);
    if (existing) {
      this.#chunks.delete(key);
      this.#totalBytes -= existing.data.byteLength;
    }
    this.#chunks.set(key, entry);
    this.#totalBytes += entry.data.byteLength;

    while (this.#totalBytes > this.#maxBytes && this.#chunks.size > 1) {
      const oldestKey = this.#chunks.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#chunks.get(oldestKey);
      this.#chunks.delete(oldestKey);
      if (oldest) this.#totalBytes -= oldest.data.byteLength;
    }
  }

  #prefetch(path: string, currentIndex: number, size: number) {
    for (let step = 1; step <= this.#readAhead; step++) {
      const nextIndex = currentIndex + step;
      if (nextIndex * this.#chunkBytes >= size) break;
      const key = chunkKey(path, nextIndex);
      if (this.#chunks.has(key) || this.#inflight.has(key)) continue;
      this.#getChunk(path, nextIndex).catch(() => {});
    }
  }
}
