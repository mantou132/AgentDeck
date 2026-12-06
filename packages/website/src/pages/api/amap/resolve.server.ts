import type { ServerLoadContext } from '@mantou/gemkit';
import type { MapData } from '../../map/_protocol';
import { resolveAmapData } from './_client.server';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
};

export async function GET({ url }: ServerLoadContext) {
  const key = process.env.AMAP_WEB_KEY;
  if (!key) {
    return new Response('Amap service is not configured', { status: 503, headers: CORS_HEADERS });
  }

  const raw = url.searchParams.get('data');
  if (!raw) return new Response('Missing data parameter', { status: 400, headers: CORS_HEADERS });

  let data: MapData;
  try {
    data = JSON.parse(raw) as MapData;
  } catch {
    return new Response('Invalid data parameter', { status: 400, headers: CORS_HEADERS });
  }

  const resolved = await resolveAmapData(data, key, { withDirections: true });
  if (!resolved.markers.length && !resolved.routes.length) {
    return new Response('No locations could be resolved', { status: 404, headers: CORS_HEADERS });
  }

  return new Response(JSON.stringify(resolved), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'content-type': 'application/json;charset=utf-8',
      'cache-control': 'public, max-age=3600, s-maxage=86400',
    },
  });
}
