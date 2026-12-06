import type { MapData, MapRoute, Position } from '../../map/_protocol';

const AMAP_API = 'https://restapi.amap.com/v3';

export type ResolvedAmapMarker = {
  name?: string;
  description?: string;
  query?: string;
  coordinates: Position;
};

export type ResolvedAmapRoute = {
  name?: string;
  coordinates: Position[];
};

export type ResolvedAmapData = {
  markers: ResolvedAmapMarker[];
  routes: ResolvedAmapRoute[];
};

export const isPosition = (value: unknown): value is Position =>
  Array.isArray(value) && value.length >= 2 && value.every((n) => typeof n === 'number' && Number.isFinite(n));

const outOfChina = (lng: number, lat: number) => lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;

const transformLat = (x: number, y: number) => {
  let ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  ret += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  ret += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return ret;
};

const transformLng = (x: number, y: number) => {
  let ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  ret += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  ret += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return ret;
};

/** Converts WGS-84 [lng, lat] to GCJ-02 [lng, lat] inside China so overlays align with Amap tiles. */
export const wgs84ToGcj02 = ([lng, lat]: Position): Position => {
  if (outOfChina(lng, lat)) return [lng, lat];
  const a = 6378245.0;
  const ee = 0.006693421622965943;
  let dLat = transformLat(lng - 105, lat - 35);
  let dLng = transformLng(lng - 105, lat - 35);
  const radLat = (lat / 180) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - ee * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return [lng + dLng, lat + dLat];
};

const parseLngLat = (text?: string): Position | undefined => {
  if (!text) return;
  const [lngStr, latStr] = text.split(',');
  const lng = Number(lngStr);
  const lat = Number(latStr);
  if (Number.isFinite(lng) && Number.isFinite(lat)) return [lng, lat];
};

const parsePolyline = (polyline?: string): Position[] => {
  if (!polyline) return [];
  const points: Position[] = [];
  for (const part of polyline.split(';')) {
    const pos = parseLngLat(part);
    if (pos) points.push(pos);
  }
  return points;
};

const distanceMeters = ([lng1, lat1]: Position, [lng2, lat2]: Position) => {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const fetchJson = async <T>(url: URL): Promise<T | undefined> => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return;
    return (await res.json()) as T;
  } catch {
    return;
  }
};

export const searchAmapPlace = async (
  query: string,
  city: string | undefined,
  key: string,
): Promise<Position | undefined> => {
  const poiUrl = new URL(`${AMAP_API}/place/text`);
  poiUrl.searchParams.set('key', key);
  poiUrl.searchParams.set('keywords', query);
  if (city) poiUrl.searchParams.set('city', city);
  poiUrl.searchParams.set('offset', '1');
  poiUrl.searchParams.set('page', '1');

  const poiRes = await fetchJson<{ status?: string; pois?: { location?: string }[] }>(poiUrl);
  const poiCoord = parseLngLat(poiRes?.status === '1' ? poiRes.pois?.[0]?.location : undefined);
  if (poiCoord) return poiCoord;

  const geoUrl = new URL(`${AMAP_API}/geocode/geo`);
  geoUrl.searchParams.set('key', key);
  geoUrl.searchParams.set('address', query);
  if (city) geoUrl.searchParams.set('city', city);

  const geoRes = await fetchJson<{ status?: string; geocodes?: { location?: string }[] }>(geoUrl);
  return parseLngLat(geoRes?.status === '1' ? geoRes.geocodes?.[0]?.location : undefined);
};

const formatCoord = ([lng, lat]: Position) => `${lng.toFixed(6)},${lat.toFixed(6)}`;

const routeSegment = async (
  from: Position,
  to: Position,
  mode: MapRoute['mode'],
  city: string | undefined,
  key: string,
): Promise<Position[]> => {
  const effectiveMode = mode || (distanceMeters(from, to) <= 3000 ? 'walking' : 'driving');
  const origin = formatCoord(from);
  const destination = formatCoord(to);

  if (effectiveMode === 'transit' && city) {
    const url = new URL(`${AMAP_API}/direction/transit/integrated`);
    url.searchParams.set('key', key);
    url.searchParams.set('origin', origin);
    url.searchParams.set('destination', destination);
    url.searchParams.set('city', city);
    const res = await fetchJson<{
      status?: string;
      route?: {
        transits?: {
          segments?: {
            walking?: { steps?: { polyline?: string }[] };
            bus?: { buslines?: { polyline?: string }[] };
          }[];
        }[];
      };
    }>(url);
    const segments = res?.status === '1' ? res.route?.transits?.[0]?.segments : undefined;
    if (segments?.length) {
      const pts: Position[] = [];
      for (const seg of segments) {
        for (const step of seg.walking?.steps || []) pts.push(...parsePolyline(step.polyline));
        const busline = seg.bus?.buslines?.[0];
        if (busline?.polyline) pts.push(...parsePolyline(busline.polyline));
      }
      if (pts.length >= 2) return pts;
    }
  }

  const endpoint = effectiveMode === 'walking' ? 'direction/walking' : 'direction/driving';
  const url = new URL(`${AMAP_API}/${endpoint}`);
  url.searchParams.set('key', key);
  url.searchParams.set('origin', origin);
  url.searchParams.set('destination', destination);
  const res = await fetchJson<{
    status?: string;
    route?: { paths?: { steps?: { polyline?: string }[] }[] };
  }>(url);
  const steps = res?.status === '1' ? res.route?.paths?.[0]?.steps : undefined;
  if (steps?.length) {
    const pts = steps.flatMap((step) => parsePolyline(step.polyline));
    if (pts.length >= 2) return pts;
  }

  return [from, to];
};

export const resolveAmapData = async (
  data: MapData,
  key: string,
  options: { withDirections?: boolean } = {},
): Promise<ResolvedAmapData> => {
  const { withDirections = true } = options;
  const cache = new Map<string, Position | undefined>();
  const resolveQuery = async (query: string): Promise<Position | undefined> => {
    if (cache.has(query)) return cache.get(query);
    const pos = await searchAmapPlace(query, data.region, key);
    cache.set(query, pos);
    return pos;
  };

  const markers: ResolvedAmapMarker[] = [];
  const rawMarkers = data.markers || [];
  const markerPositions = await Promise.all(
    rawMarkers.map((m) => {
      if (isPosition(m.coordinates)) return Promise.resolve(wgs84ToGcj02(m.coordinates));
      const q = m.query || m.name;
      return q ? resolveQuery(q) : Promise.resolve(undefined);
    }),
  );
  rawMarkers.forEach((m, i) => {
    const pos = markerPositions[i];
    if (pos) markers.push({ name: m.name, description: m.description, query: m.query, coordinates: pos });
  });

  const routes: ResolvedAmapRoute[] = [];
  for (const route of data.routes || []) {
    if (route.stops?.length) {
      const stopCoords = (
        await Promise.all(
          route.stops.map((stop) => (isPosition(stop) ? Promise.resolve(wgs84ToGcj02(stop)) : resolveQuery(stop))),
        )
      ).filter((pos): pos is Position => !!pos);
      if (stopCoords.length >= 2) {
        if (withDirections) {
          const segments = await Promise.all(
            stopCoords
              .slice(0, -1)
              .map((from, i) => routeSegment(from, stopCoords[i + 1], route.mode, data.region, key)),
          );
          routes.push({ name: route.name, coordinates: segments.flat() });
        } else {
          routes.push({ name: route.name, coordinates: stopCoords });
        }
      }
    } else if (route.track?.length) {
      const valid = route.track.filter(isPosition).map(wgs84ToGcj02);
      if (valid.length >= 2) routes.push({ name: route.name, coordinates: valid });
    }
  }

  return { markers, routes };
};
