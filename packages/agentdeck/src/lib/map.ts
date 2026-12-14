import { isTauri } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import type { LngLatBoundsLike } from 'maplibre-gl';
import { WEBSITE_URL } from 'src/config';
import { i18n } from 'src/i18n';

export type Position = [lng: number, lat: number];

export type MapMarker = {
  name?: string;
  description?: string;
  query?: string;
  coordinates?: Position;
};

export type MapRoute = {
  name?: string;
  mode?: 'walking' | 'driving' | 'transit';
  stops?: (string | Position)[];
  track?: Position[];
};

/** Body of an `agentdeck-map` fenced block, as taught by the host's map skill. */
export type MapData = {
  title?: string;
  region?: string;
  markers?: MapMarker[];
  routes?: MapRoute[];
};

export type ResolvedPlace = {
  name?: string;
  query?: string;
  coordinates: Position;
};

export const APPLE_MAP_EMBED_URL = `${WEBSITE_URL}/map`;
export const APPLE_MAP_SNAPSHOT_URL = `${WEBSITE_URL}/api/map-snapshot`;
export const AMAP_RESOLVE_URL = `${WEBSITE_URL}/api/amap/resolve`;
export const AMAP_SNAPSHOT_URL = `${WEBSITE_URL}/api/amap/snapshot`;
export const MAP_TIMEOUT_MS = 8000;

export type ResolvedAmapData = {
  markers: { name?: string; description?: string; query?: string; coordinates: Position }[];
  routes: { name?: string; coordinates: Position[] }[];
};

export const isPosition = (value: unknown): value is Position =>
  Array.isArray(value) && value.length >= 2 && value.every((n) => typeof n === 'number' && Number.isFinite(n));

const isStop = (value: unknown): value is string | Position =>
  isPosition(value) || (typeof value === 'string' && value.trim().length > 0);

export const parseMap = (source: string): MapData | undefined => {
  try {
    const data: MapData = JSON.parse(source);
    const region = typeof data.region === 'string' ? data.region.trim() || undefined : undefined;
    const markers = (data.markers || []).filter(
      (marker) =>
        marker &&
        (isPosition(marker.coordinates) ||
          (typeof marker.query === 'string' && marker.query.trim().length > 0) ||
          (typeof marker.name === 'string' && marker.name.trim().length > 0)),
    );
    const routes = (data.routes || []).filter((route) => {
      if (!route) return false;
      const stopCount = Array.isArray(route.stops) ? route.stops.filter(isStop).length : 0;
      const trackCount = Array.isArray(route.track) ? route.track.filter(isPosition).length : 0;
      return stopCount > 1 || trackCount > 1;
    });
    if (markers.length || routes.length) return { title: data.title, region, markers, routes };
  } catch {}
};

export const positionsOf = ({ markers = [], routes = [] }: MapData): Position[] => [
  ...markers.map(({ coordinates }) => coordinates).filter(isPosition),
  ...routes.flatMap(({ stops = [], track = [] }) => [...track.filter(isPosition), ...stops.filter(isPosition)]),
];

export const hasCoordinates = (data: MapData) => positionsOf(data).length > 0;

const OVERSEAS_HINT_RE =
  /日本|东京|大阪|京都|北海道|冲绳|韩国|首尔|釜山|新加坡|泰国|曼谷|清迈|越南|马来西亚|吉隆坡|印尼|巴厘|美国|纽约|旧金山|洛杉矶|西雅图|波士顿|芝加哥|英国|伦敦|法国|巴黎|德国|柏林|慕尼黑|意大利|罗马|米兰|西班牙|瑞士|荷兰|澳洲|澳大利亚|悉尼|墨尔本|新西兰|加拿大|温哥华|多伦多|欧洲/i;

const isInChinaBounds = ([lng, lat]: Position) => {
  if (lng < 73 || lng > 135.5 || lat < 18 || lat > 53.6) return false;
  // Exclude Japan / South Korea on the eastern edge.
  if (lng > 128 && lat > 24 && lat < 46) return false;
  return true;
};

export const isChinaMap = (data: MapData): boolean => {
  const positions = positionsOf(data);
  if (positions.length) return isInChinaBounds(positions[0]);
  const text = [
    data.region || '',
    data.title || '',
    ...(data.markers || []).map((m) => `${m.query || ''} ${m.name || ''}`),
    ...(data.routes || []).flatMap((r) => (r.stops || []).filter((s): s is string => typeof s === 'string')),
  ].join(' ');
  return /[\u4e00-\u9fff]/.test(text) && !OVERSEAS_HINT_RE.test(text);
};

export const buildAmapSnapshotUrl = (data: MapData): string => {
  const url = new URL(AMAP_SNAPSHOT_URL);
  url.searchParams.set('data', JSON.stringify(data));
  return url.toString();
};

export const fetchAmapResolved = async (data: MapData, signal?: AbortSignal): Promise<ResolvedAmapData> => {
  const url = new URL(AMAP_RESOLVE_URL);
  url.searchParams.set('data', JSON.stringify(data));
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Amap resolve failed (${res.status})`);
  return (await res.json()) as ResolvedAmapData;
};

export const boundsOf = (data: MapData): LngLatBoundsLike => {
  const positions = positionsOf(data);
  const lngs = positions.map(([lng]) => lng);
  const lats = positions.map(([, lat]) => lat);
  return [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)];
};

export const isDarkTheme = () => !!globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches;
export const isZhLocale = () => i18n.currentLanguage.startsWith('zh');
export const getAppleLang = () => (isZhLocale() ? 'zh-CN' : 'en-US');

export const mapTitle = (data?: MapData) =>
  data?.title || data?.markers?.[0]?.name || data?.markers?.[0]?.query || data?.region || i18n.get('map.title');

const qualifyQuery = (query: string, region?: string) =>
  region && !query.includes(region) ? `${region} ${query}` : query;

const downsamplePositions = (positions: Position[], maxPoints: number): Position[] => {
  if (positions.length <= maxPoints) return positions;
  const step = (positions.length - 1) / (maxPoints - 1);
  return Array.from({ length: maxPoints }, (_, i) => positions[Math.round(i * step)]);
};

export const buildAppleSnapshotUrl = (data: MapData): string | undefined => {
  const annotations: { point: string; color: string; markerStyle: string }[] = [];
  const overlays: { points: [number, number][]; strokeColor: string; lineWidth: number }[] = [];
  let fallbackCenter: string | undefined;

  for (const marker of (data.markers || []).slice(0, 20)) {
    if (isPosition(marker.coordinates)) {
      annotations.push({
        point: `${marker.coordinates[1]},${marker.coordinates[0]}`,
        color: '007aff',
        markerStyle: 'balloon',
      });
    } else if (!fallbackCenter) {
      const q = marker.query || marker.name;
      if (q) fallbackCenter = qualifyQuery(q, data.region);
    }
  }

  for (const route of data.routes || []) {
    const track = (route.track || []).filter(isPosition);
    if (track.length >= 2) {
      overlays.push({
        points: downsamplePositions(track, 60).map(([lng, lat]) => [lat, lng]),
        strokeColor: '007aff',
        lineWidth: 4,
      });
    } else if (route.stops?.length) {
      const valid = route.stops.filter(isStop);
      if (valid.length >= 2) {
        for (const stop of [valid[0], valid[valid.length - 1]]) {
          if (isPosition(stop)) {
            if (annotations.length < 20) {
              annotations.push({ point: `${stop[1]},${stop[0]}`, color: '007aff', markerStyle: 'balloon' });
            }
          } else if (!fallbackCenter) {
            fallbackCenter = qualifyQuery(stop.trim(), data.region);
          }
        }
      }
    }
  }

  const url = new URL(APPLE_MAP_SNAPSHOT_URL);
  if (annotations.length || overlays.length) {
    const singlePoint = annotations.length === 1 && !overlays.length;
    url.searchParams.set('center', singlePoint ? annotations[0].point : 'auto');
    if (singlePoint) url.searchParams.set('z', '14');
    if (annotations.length) url.searchParams.set('annotations', JSON.stringify(annotations));
    if (overlays.length) url.searchParams.set('overlays', JSON.stringify(overlays));
  } else if (fallbackCenter) {
    // Apple Web Snapshots only accepts lat,lng or "center" inside annotations[].point; addresses work in `center`.
    url.searchParams.set('center', fallbackCenter);
    url.searchParams.set('z', '14');
    url.searchParams.set('annotations', JSON.stringify([{ point: 'center', color: '007aff', markerStyle: 'balloon' }]));
  } else {
    return;
  }

  url.searchParams.set('size', '640x320');
  url.searchParams.set('scale', '2');
  url.searchParams.set('colorScheme', isDarkTheme() ? 'dark' : 'light');
  url.searchParams.set('lang', getAppleLang());
  url.searchParams.set('poi', '1');
  return url.toString();
};

const formatStop = (stop: string | Position, region?: string) =>
  isPosition(stop) ? `${stop[1]},${stop[0]}` : qualifyQuery(stop.trim(), region);

export const buildExternalMapUrls = (
  data: MapData,
  resolved?: ResolvedPlace[],
): { appUrl?: string; webUrl: string } | undefined => {
  const isApple = /iPhone|iPad|iPod|Macintosh/i.test(navigator.userAgent);
  const isAndroid = /Android/i.test(navigator.userAgent);
  const route = data.routes?.[0];
  if (route) {
    let startStr: string | undefined;
    let endStr: string | undefined;
    let endCoords: Position | undefined;
    const track = (route.track || []).filter(isPosition);
    if (track.length >= 2) {
      startStr = `${track[0][1]},${track[0][0]}`;
      endCoords = track[track.length - 1];
      endStr = `${endCoords[1]},${endCoords[0]}`;
    } else if (route.stops?.length) {
      const valid = route.stops.filter(isStop);
      if (valid.length >= 2) {
        const first = valid[0];
        const last = valid[valid.length - 1];
        startStr = formatStop(first, data.region);
        endStr = formatStop(last, data.region);
        endCoords = isPosition(last) ? last : undefined;
      }
    }
    if (startStr && endStr) {
      const appleQuery = `saddr=${encodeURIComponent(startStr)}&daddr=${encodeURIComponent(endStr)}`;
      if (isApple) {
        return { appUrl: `maps://?${appleQuery}`, webUrl: `https://maps.apple.com/?${appleQuery}` };
      }
      const webUrl = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(startStr)}&destination=${encodeURIComponent(endStr)}`;
      if (isAndroid) {
        const appUrl = endCoords
          ? `geo:${endCoords[1]},${endCoords[0]}?q=${endCoords[1]},${endCoords[0]}(${encodeURIComponent(data.title || '')})`
          : `geo:0,0?q=${encodeURIComponent(endStr)}`;
        return { appUrl, webUrl };
      }
      return { webUrl };
    }
  }

  const resolvedFirst = resolved?.[0];
  const marker = data.markers?.[0];
  if (!marker && !resolvedFirst) return;
  const coords = resolvedFirst?.coordinates || (isPosition(marker?.coordinates) ? marker?.coordinates : undefined);
  const queryText = marker?.query ? qualifyQuery(marker.query, data.region) : undefined;
  const label = queryText || marker?.name || resolvedFirst?.name || data.title || '';

  if (coords) {
    const [lng, lat] = coords;
    const encoded = encodeURIComponent(label);
    if (isApple) {
      return {
        appUrl: `maps://?ll=${lat},${lng}&q=${encoded}`,
        webUrl: `https://maps.apple.com/?ll=${lat},${lng}&q=${encoded}`,
      };
    }
    const webUrl = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
    if (isAndroid) {
      return { appUrl: `geo:${lat},${lng}?q=${lat},${lng}(${encoded})`, webUrl };
    }
    return { webUrl };
  }

  if (!label) return;
  const encoded = encodeURIComponent(label);
  if (isApple) {
    return { appUrl: `maps://?q=${encoded}`, webUrl: `https://maps.apple.com/?q=${encoded}` };
  }
  const webUrl = `https://www.google.com/maps/search/?api=1&query=${encoded}`;
  if (isAndroid) {
    return { appUrl: `geo:0,0?q=${encoded}`, webUrl };
  }
  return { webUrl };
};

export const openExternalMap = async (data?: MapData, resolved?: ResolvedPlace[]) => {
  if (!data) return;
  const urls = buildExternalMapUrls(data, resolved);
  if (!urls) return;
  if (!isTauri()) {
    window.open(urls.webUrl, '_blank', 'noopener,noreferrer');
    return;
  }
  if (urls.appUrl) {
    try {
      await openUrl(urls.appUrl);
      return;
    } catch {}
  }
  try {
    await openUrl(urls.webUrl);
  } catch {
    window.open(urls.webUrl, '_blank');
  }
};
