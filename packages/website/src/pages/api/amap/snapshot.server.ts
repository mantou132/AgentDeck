import type { ServerContext } from '@mantou/gemkit';
import type { MapData, Position } from '../../map/_protocol';
import { resolveAmapData } from './_client.server';

const STATIC_MAP_URL = 'https://restapi.amap.com/v3/staticmap';
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const downsample = (points: Position[], maxPoints: number): Position[] => {
  if (points.length <= maxPoints) return points;
  const step = (points.length - 1) / (maxPoints - 1);
  return Array.from({ length: maxPoints }, (_, i) => points[Math.round(i * step)]);
};

const fmt = ([lng, lat]: Position) => `${lng.toFixed(6)},${lat.toFixed(6)}`;

export async function GET({ url }: ServerContext) {
  const key = process.env.AMAP_WEB_KEY;
  if (!key) {
    return new Response('Amap snapshot service is not configured', { status: 503 });
  }

  const raw = url.searchParams.get('data');
  if (!raw) return new Response('Missing data parameter', { status: 400 });

  let data: MapData;
  try {
    data = JSON.parse(raw) as MapData;
  } catch {
    return new Response('Invalid data parameter', { status: 400 });
  }

  const resolved = await resolveAmapData(data, key, { withDirections: false });
  if (!resolved.markers.length && !resolved.routes.length) {
    return new Response('No locations could be resolved', { status: 404 });
  }

  const upstream = new URL(STATIC_MAP_URL);
  upstream.searchParams.set('key', key);
  upstream.searchParams.set('size', '640*320');
  upstream.searchParams.set('scale', '2');

  const markerCoords = resolved.markers.slice(0, 10).map((m) => m.coordinates);
  if (markerCoords.length) {
    upstream.searchParams.set('markers', `mid,0x007aff,:${markerCoords.map(fmt).join(';')}`);
  }

  const route = resolved.routes[0];
  if (route && route.coordinates.length >= 2) {
    const pts = downsample(route.coordinates, 40).map(fmt).join(';');
    upstream.searchParams.set('paths', `4,0x007aff,1,,:${pts}`);
  }

  if (markerCoords.length === 1 && !route) {
    upstream.searchParams.set('location', fmt(markerCoords[0]));
    upstream.searchParams.set('zoom', '15');
  }

  let response: Response;
  try {
    response = await fetch(upstream, { signal: AbortSignal.timeout(8000) });
  } catch {
    return new Response('Upstream Amap snapshot timeout', { status: 504 });
  }

  const rawType = response.headers.get('content-type') || '';
  const mimeType = rawType.split(';')[0].trim().toLowerCase();
  if (!response.ok || !ALLOWED_IMAGE_TYPES.has(mimeType)) {
    return new Response('Upstream Amap snapshot failed', { status: 502 });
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
