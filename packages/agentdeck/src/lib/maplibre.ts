import type { Map as MapLibreMap, MapOptions } from 'maplibre-gl';
import { boundsOf, isDarkTheme, isPosition, isZhLocale, type MapData, type MapMarker, type Position } from './map';

/**
 * MapLibre ships as `/maplibre/` static files (see `rsbuild.config.ts`) and loads from there, so its worker shares the same
 * modules; the worker URL is set explicitly because MapLibre only derives it from `http(s)` module URLs, not `tauri://`.
 */
export const MAPLIBRE_BASE = new URL('/maplibre/', location.href).href;

let maplibre: Promise<typeof import('maplibre-gl')> | undefined;
export const loadMapLibre = () => {
  maplibre ||= import(/* webpackIgnore: true */ `${MAPLIBRE_BASE}maplibre-gl.mjs`).then((module) => {
    module.setWorkerUrl(`${MAPLIBRE_BASE}maplibre-gl-worker.mjs`);
    return module;
  });
  return maplibre;
};

export const getMapTheme = () => (isDarkTheme() ? 'dark' : 'positron');
const getMapStyleUrl = () => `https://tiles.openfreemap.org/styles/${getMapTheme()}`;

const localizeLabels = (map: MapLibreMap) => {
  if (!isZhLocale()) return;
  for (const layer of map.getStyle().layers) {
    if (layer.type !== 'symbol') continue;
    const textField = layer.layout?.['text-field'];
    if (textField && JSON.stringify(textField).includes('name')) {
      map.setLayoutProperty(layer.id, 'text-field', ['coalesce', ['get', 'name:zh'], ['get', 'name']]);
    }
  }
};

const addOverlay = (map: MapLibreMap, { markers = [], routes = [] }: MapData, accent: string, halo: string) => {
  const routeFeatures = routes
    .map(({ name, stops = [], track = [] }) => {
      const coords = track.length ? track.filter(isPosition) : stops.filter(isPosition);
      return coords.length >= 2
        ? {
            type: 'Feature' as const,
            properties: { name },
            geometry: { type: 'LineString' as const, coordinates: coords },
          }
        : undefined;
    })
    .filter((f): f is NonNullable<typeof f> => !!f);

  const markerFeatures = markers
    .filter((m): m is MapMarker & { coordinates: Position } => isPosition(m.coordinates))
    .map(({ name, description, coordinates }) => ({
      type: 'Feature' as const,
      properties: { name, description },
      geometry: { type: 'Point' as const, coordinates },
    }));

  map.addSource('deck-routes', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: routeFeatures },
  });
  map.addSource('deck-markers', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: markerFeatures },
  });
  const line = { 'line-cap': 'round', 'line-join': 'round' } as const;
  map.addLayer({
    id: 'deck-route-casing',
    type: 'line',
    source: 'deck-routes',
    layout: line,
    paint: { 'line-color': halo, 'line-width': 7 },
  });
  map.addLayer({
    id: 'deck-route',
    type: 'line',
    source: 'deck-routes',
    layout: line,
    paint: { 'line-color': accent, 'line-width': 4 },
  });
  map.addLayer({
    id: 'deck-marker',
    type: 'circle',
    source: 'deck-markers',
    paint: { 'circle-radius': 7, 'circle-color': accent, 'circle-stroke-width': 2, 'circle-stroke-color': halo },
  });
  map.addLayer({
    id: 'deck-marker-label',
    type: 'symbol',
    source: 'deck-markers',
    layout: {
      'text-field': ['coalesce', ['get', 'name'], ''],
      'text-font': ['Noto Sans Regular'],
      'text-size': 13,
      'text-variable-anchor': ['top', 'bottom', 'right', 'left'],
      'text-radial-offset': 0.8,
      'text-optional': true,
    },
    paint: { 'text-color': accent, 'text-halo-color': halo, 'text-halo-width': 1.5 },
  });
};

export const createMapLibre = async (container: HTMLElement, data: MapData, options: Partial<MapOptions> = {}) => {
  const maplibregl = await loadMapLibre();
  const map = new maplibregl.Map({
    container,
    style: getMapStyleUrl(),
    bounds: boundsOf(data),
    fitBoundsOptions: { padding: 40, maxZoom: 15 },
    ...options,
  });
  // WebGL needs concrete colors; the container's `color` resolves the theme's `light-dark()`.
  const { color: accent, backgroundColor: halo } = getComputedStyle(container);
  map.on('load', () => {
    localizeLabels(map);
    addOverlay(map, data, accent, halo);
  });
  return map;
};
