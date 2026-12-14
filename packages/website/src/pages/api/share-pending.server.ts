import { createHash } from 'node:crypto';
import type { ServerContext } from '@mantou/gemkit';
import { getS3Config, signS3Url } from '../../lib/s3.server';

const VALID_ID = /^[A-Za-z0-9_-]{6,32}$/;
const VALID_SCREEN = /^\d{2,4}x\d{2,4}$/;
const PENDING_TTL_MS = 5 * 60 * 1000;

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'cache-control': 'no-store',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...CORS_HEADERS },
  });
}

function getClientIp(request: Request): string | null {
  const forwarded = request.headers.get('x-forwarded-for');
  const ip = forwarded?.split(',')[0]?.trim() || request.headers.get('x-real-ip')?.trim();
  return ip || null;
}

function normalizeOs(explicit: unknown, ua: string | null): 'ios' | 'android' | null {
  if (explicit === 'ios' || explicit === 'android') return explicit;
  if (!ua) return null;
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return null;
}

function normalizeScreen(raw: unknown): string {
  return typeof raw === 'string' && VALID_SCREEN.test(raw) ? raw : '';
}

function pendingKey(ip: string, os: 'ios' | 'android', screen: string): string {
  const hash = createHash('sha256').update(`${ip}:${os}:${screen}`).digest('hex').slice(0, 32);
  return `_pending/${hash}.json`;
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST({ request }: ServerContext) {
  const config = getS3Config();
  const ip = getClientIp(request);
  if (!config || !ip) return json({ ok: false });

  let payload: { id?: unknown; name?: unknown; os?: unknown; screen?: unknown };
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false }, 400);
  }

  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  const name = typeof payload.name === 'string' ? payload.name.trim().slice(0, 100) : '';
  const os = normalizeOs(payload.os, request.headers.get('user-agent'));
  if (!VALID_ID.test(id) || !os) return json({ ok: false }, 400);

  const key = pendingKey(ip, os, normalizeScreen(payload.screen));
  try {
    await fetch(signS3Url(config, key, 'PUT', 60), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, ...(name ? { name } : {}), expiresAt: Date.now() + PENDING_TTL_MS }),
      signal: AbortSignal.timeout(3000),
    });
    return json({ ok: true });
  } catch {
    return json({ ok: false });
  }
}

export async function GET({ request }: ServerContext) {
  const config = getS3Config();
  const ip = getClientIp(request);
  const url = new URL(request.url);
  const os = normalizeOs(url.searchParams.get('os'), request.headers.get('user-agent'));
  if (!config || !ip || !os) return json({ id: null });

  const key = pendingKey(ip, os, normalizeScreen(url.searchParams.get('screen')));
  try {
    const res = await fetch(signS3Url(config, key, 'GET', 60), {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return json({ id: null });

    const data = (await res.json()) as { id?: unknown; name?: unknown; expiresAt?: unknown };
    await fetch(signS3Url(config, key, 'DELETE', 60), {
      method: 'DELETE',
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});

    const id = typeof data.id === 'string' ? data.id : '';
    const name = typeof data.name === 'string' ? data.name.trim().slice(0, 100) : undefined;
    const expiresAt = typeof data.expiresAt === 'number' ? data.expiresAt : 0;
    if (expiresAt > Date.now() && VALID_ID.test(id)) {
      return json({ id, ...(name ? { name } : {}) });
    }
    return json({ id: null });
  } catch {
    return json({ id: null });
  }
}
