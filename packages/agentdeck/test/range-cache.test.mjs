import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/range-cache.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
});
const exports = {};
vm.runInNewContext(outputText, { exports });
const { RangeChunkCache } = exports;

const makeFile = (size, seed = 0) => {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) buf[i] = (i + seed) & 0xff;
  return buf;
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('aligns ranges to chunks, skips read-ahead on 2-byte probes, and prefetches next chunks on playback', async () => {
  const file = makeFile(40);
  const calls = [];
  const cache = new RangeChunkCache({
    chunkBytes: 10,
    maxBytes: 100,
    readAhead: 2,
    readChunk: async (path, offset, length) => {
      calls.push([path, offset, length]);
      return { data: file.subarray(offset, offset + length), size: file.length };
    },
  });

  // WebKit initial 2-byte probe fetches chunk 0 without prefetching chunk 1/2
  const probe = await cache.read('/a.mp4', 0, 2);
  await flush();
  assert.deepEqual([...probe.data], [0, 1]);
  assert.equal(probe.size, 40);
  assert.deepEqual(calls, [['/a.mp4', 0, 10]]);

  // Real playback range hits cached chunk 0 and prefetches chunks 1 and 2
  const first = await cache.read('/a.mp4', 0, 10);
  await flush();
  assert.deepEqual([...first.data], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(calls, [
    ['/a.mp4', 0, 10],
    ['/a.mp4', 10, 10],
    ['/a.mp4', 20, 10],
  ]);

  // Reading chunk 1 hits cache directly and prefetches chunk 3 (capped at EOF)
  const second = await cache.read('/a.mp4', 12, 5);
  await flush();
  assert.deepEqual([...second.data], [12, 13, 14, 15, 16]);
  assert.deepEqual(calls, [
    ['/a.mp4', 0, 10],
    ['/a.mp4', 10, 10],
    ['/a.mp4', 20, 10],
    ['/a.mp4', 30, 10],
  ]);

  // Scrubbing back to chunk 0 hits cache with zero new fetches
  const seekBack = await cache.read('/a.mp4', 4, 4);
  assert.deepEqual([...seekBack.data], [4, 5, 6, 7]);
  assert.equal(calls.length, 4);

  // A range crossing multiple chunk boundaries returns the exact requested length without truncating
  const cross = await cache.read('/a.mp4', 7, 16);
  assert.deepEqual([...cross.data], [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
  assert.equal(calls.length, 4);
});

test('deduplicates concurrent requests for the same chunk and does not cache failures', async () => {
  let attempts = 0;
  let release;
  const cache = new RangeChunkCache({
    chunkBytes: 10,
    maxBytes: 100,
    readAhead: 0,
    readChunk: async (_path, offset, length) => {
      attempts++;
      if (attempts === 1) throw new Error('temporary network drop');
      await new Promise((resolve) => {
        release = resolve;
      });
      return { data: makeFile(20).subarray(offset, offset + length), size: 20 };
    },
  });

  await assert.rejects(cache.read('/a.mp4', 0, 5), /temporary network drop/);

  const p1 = cache.read('/a.mp4', 0, 4);
  const p2 = cache.read('/a.mp4', 2, 5);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(attempts, 2);
  assert.deepEqual([...r1.data], [0, 1, 2, 3]);
  assert.deepEqual([...r2.data], [2, 3, 4, 5, 6]);
});

test('evicts least-recently-used chunks and respects syncFile / invalidate / clear', async () => {
  let file = makeFile(30, 0);
  let mtime = 1000;
  const calls = [];
  const cache = new RangeChunkCache({
    chunkBytes: 10,
    maxBytes: 20,
    readAhead: 0,
    readChunk: async (_path, offset, length) => {
      calls.push(offset);
      return { data: file.subarray(offset, offset + length), size: file.length, mtime };
    },
  });

  await cache.read('/a.mp4', 0, 10);
  await cache.read('/a.mp4', 10, 10);
  // Touch chunk 0 so chunk 1 becomes LRU
  await cache.read('/a.mp4', 0, 5);
  // Loading chunk 2 evicts chunk 1, keeping chunks 0 and 2
  await cache.read('/a.mp4', 20, 10);
  assert.deepEqual(calls, [0, 10, 20]);

  await cache.read('/a.mp4', 0, 5);
  assert.equal(calls.length, 3);
  await cache.read('/a.mp4', 10, 5);
  assert.deepEqual(calls, [0, 10, 20, 10]);

  // Reopening same file keeps cache
  cache.syncFile('/a.mp4', 30, mtime);
  await cache.read('/a.mp4', 10, 5);
  assert.equal(calls.length, 4);

  // Overwriting same-size file with a newer mtime invalidates cache
  file = makeFile(30, 5);
  mtime = 2000;
  cache.syncFile('/a.mp4', 30, mtime);
  const fresh = await cache.read('/a.mp4', 0, 4);
  assert.deepEqual([...fresh.data], [5, 6, 7, 8]);
  assert.equal(calls.length, 5);

  // Explicit invalidate and clear drop cached chunks
  cache.invalidate('/a.mp4');
  await cache.read('/a.mp4', 0, 4);
  assert.equal(calls.length, 6);

  cache.clear();
  await cache.read('/a.mp4', 0, 4);
  assert.equal(calls.length, 7);
});

test('in-flight reads settling after invalidate or clear do not repopulate the cache', async () => {
  let version = 1;
  let releaseFirst;
  const cache = new RangeChunkCache({
    chunkBytes: 10,
    maxBytes: 100,
    readAhead: 0,
    readChunk: async (_path, offset, length) => {
      const current = version;
      if (current === 1) {
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      return { data: makeFile(20, current * 10).subarray(offset, offset + length), size: 20, mtime: current };
    },
  });

  const staleRead = cache.read('/a.mp4', 0, 4);
  cache.clear();
  version = 2;
  releaseFirst();
  await staleRead;

  const fresh = await cache.read('/a.mp4', 0, 4);
  assert.deepEqual([...fresh.data], [20, 21, 22, 23]);
});
