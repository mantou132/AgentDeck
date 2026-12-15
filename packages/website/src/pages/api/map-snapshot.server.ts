import type { ServerContext } from '@mantou/gemkit';

const SNAPSHOT_ENDPOINT = 'https://snapshot.apple-mapkit.com/api/v1/snapshot';
const SNAPSHOT_REFERER = 'https://agentdeck.xianqiao.wang/';
const ALLOWED_PARAMS = [
  'center',
  'z',
  'spn',
  'size',
  'scale',
  't',
  'colorScheme',
  'lang',
  'annotations',
  'overlays',
  'poi',
];

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export async function GET({ url }: ServerContext) {
  const token = process.env.APPLE_MAPKIT_SNAPSHOT_TOKEN;
  if (!token) {
    return new Response('Map snapshot service is not configured', { status: 503 });
  }

  const upstream = new URL(SNAPSHOT_ENDPOINT);
  for (const key of ALLOWED_PARAMS) {
    const value = url.searchParams.get(key);
    if (value !== null && value !== '') upstream.searchParams.set(key, value);
  }
  if (!upstream.searchParams.has('center')) {
    return new Response('Missing center parameter', { status: 400 });
  }
  upstream.searchParams.set('token', token);

  let response: Response;
  try {
    response = await fetch(upstream, {
      headers: { Referer: SNAPSHOT_REFERER },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return new Response('Upstream snapshot timeout', { status: 504 });
  }

  if (!response.ok) {
    return new Response('Upstream snapshot failed', { status: response.status >= 500 ? 502 : response.status });
  }

  const rawType = response.headers.get('content-type') || 'image/png';
  const mimeType = rawType.split(';')[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(mimeType)) {
    return new Response('Invalid upstream content type', { status: 502 });
  }

  return new Response(response.body, {
    status: 200,
    headers: {
      'content-type': mimeType,
      'x-content-type-options': 'nosniff',
      'cache-control': 'public, max-age=86400, s-maxage=604800',
      'access-control-allow-origin': '*',
    },
  });
}
