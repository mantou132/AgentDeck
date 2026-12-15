import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { ServerContext } from '@mantou/gemkit';
import { getPublicShareBaseUrl } from '../../../lib/s3.server';

const VALID_ID = /^[a-z0-9]{6,32}$/;
const CACHE_ROOT = '/tmp/agentdeck-share-apps';
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 512;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const inFlight = new Map<string, Promise<boolean>>();

function readCString(buf: Uint8Array, start: number, length: number): string {
  let end = start;
  const max = start + length;
  while (end < max && buf[end] !== 0) end++;
  return Buffer.from(buf.subarray(start, end)).toString('utf8');
}

function parseOctal(buf: Uint8Array, start: number, length: number): number {
  const text = readCString(buf, start, length).trim();
  if (!text) return 0;
  const n = Number.parseInt(text, 8);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parsePaxPath(data: Uint8Array): string | null {
  const text = Buffer.from(data).toString('utf8');
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(' ', offset);
    if (space < 0) break;
    const len = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, offset + len).replace(/\n$/, '');
    if (record.startsWith('path=')) return record.slice(5);
    offset += len;
  }
  return null;
}

function normalizeRelPath(raw: string): string | null {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) return null;
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) return null;
  return parts.join('/');
}

function extractTarGz(gzBytes: Uint8Array, targetDir: string): void {
  const tar = gunzipSync(gzBytes);
  let offset = 0;
  let fileCount = 0;
  let totalBytes = 0;
  let nextLongPath: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const size = parseOctal(header, 124, 12);
    const typeFlag = header[156];
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error('Truncated tar archive');

    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    // GNU LongLink ('L' = 76)
    if (typeFlag === 76) {
      nextLongPath = readCString(tar, dataStart, size);
      continue;
    }
    // PAX extended header ('x' = 120)
    if (typeFlag === 120) {
      const paxPath = parsePaxPath(tar.subarray(dataStart, dataEnd));
      if (paxPath) nextLongPath = paxPath;
      continue;
    }

    const name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const rawPath = nextLongPath ?? (prefix ? `${prefix}/${name}` : name);
    nextLongPath = null;

    // Regular file ('0' = 48, '\0' = 0)
    if (typeFlag !== 0 && typeFlag !== 48) continue;

    const rel = normalizeRelPath(rawPath);
    if (!rel) continue;

    fileCount++;
    totalBytes += size;
    if (fileCount > MAX_FILES || totalBytes > MAX_UNPACKED_BYTES) {
      throw new Error('Archive exceeds extraction limits');
    }

    const dest = path.join(targetDir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, tar.subarray(dataStart, dataEnd));
  }
}

async function ensureUnpacked(id: string): Promise<boolean> {
  const dir = path.join(CACHE_ROOT, id);
  if (existsSync(path.join(dir, 'index.html'))) return true;

  const existing = inFlight.get(id);
  if (existing) return existing;

  const task = (async () => {
    const tmpDir = path.join(CACHE_ROOT, `.tmp-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      const base = getPublicShareBaseUrl();
      const res = await fetch(`${base}/${encodeURIComponent(id)}/app.tar.gz`, {
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return false;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_ARCHIVE_BYTES) return false;

      mkdirSync(tmpDir, { recursive: true });
      extractTarGz(buf, tmpDir);
      if (!existsSync(path.join(tmpDir, 'index.html'))) return false;

      mkdirSync(CACHE_ROOT, { recursive: true });
      if (!existsSync(dir)) {
        renameSync(tmpDir, dir);
      } else {
        rmSync(tmpDir, { recursive: true, force: true });
      }
      return true;
    } catch {
      rmSync(tmpDir, { recursive: true, force: true });
      return false;
    } finally {
      inFlight.delete(id);
    }
  })();

  inFlight.set(id, task);
  return task;
}

async function handleRequest(request: Request, headOnly: boolean): Promise<Response> {
  const url = new URL(request.url);
  const suffix = url.pathname.replace(/^\/api\/a\/?/, '');
  const slash = suffix.indexOf('/');
  const rawId = slash === -1 ? suffix : suffix.slice(0, slash);
  const rawRel = slash === -1 ? '' : suffix.slice(slash + 1);

  if (!VALID_ID.test(rawId)) {
    return new Response('Invalid app ID', { status: 400 });
  }

  const reqHost = (request.headers.get('x-share-host') || '').trim().toLowerCase();
  if (reqHost !== `a-${rawId}.xianqiao.wang`) {
    return new Response('Forbidden', { status: 403 });
  }

  let decodedRel: string;
  try {
    decodedRel = decodeURIComponent(rawRel);
  } catch {
    return new Response('Invalid path', { status: 400 });
  }

  const normalized = !decodedRel || decodedRel.endsWith('/') ? `${decodedRel}index.html` : decodedRel;
  const relPath = normalizeRelPath(normalized);
  if (!relPath) {
    return new Response('Invalid path', { status: 400 });
  }

  const ready = await ensureUnpacked(rawId);
  if (!ready) {
    return new Response('App not found', { status: 404 });
  }

  const baseDir = path.resolve(CACHE_ROOT, rawId);
  const filePath = path.resolve(baseDir, relPath);
  if (!filePath.startsWith(`${baseDir}${path.sep}`)) {
    return new Response('Forbidden', { status: 403 });
  }

  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    return new Response('Not found', { status: 404 });
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const headers: Record<string, string> = {
    'content-type': contentType,
    'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  };

  if (headOnly) {
    return new Response(null, { status: 200, headers });
  }
  return new Response(readFileSync(filePath), { status: 200, headers });
}

export function GET({ request }: ServerContext) {
  return handleRequest(request, false);
}

export function HEAD({ request }: ServerContext) {
  return handleRequest(request, true);
}
