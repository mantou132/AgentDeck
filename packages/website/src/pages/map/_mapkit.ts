import type { MapRoute, Position } from './_protocol';

export type MapKitCoordinate = { latitude: number; longitude: number };
export type MapKitRegion = unknown;
export type MapKitOverlay = unknown;
export type MapKitAnnotation = unknown;

export type MapKitMap = {
  colorScheme: string;
  region: MapKitRegion;
  addAnnotations: (annotations: MapKitAnnotation[]) => void;
  removeAnnotations: (annotations: MapKitAnnotation[]) => void;
  addOverlays: (overlays: MapKitOverlay[]) => void;
  removeOverlays: (overlays: MapKitOverlay[]) => void;
  showItems: (items: unknown[], options?: { animate?: boolean; padding?: unknown }) => void;
  destroy: () => void;
};

export type MapKitGlobal = {
  init: (options: { authorizationCallback: (done: (token: string) => void) => void; language?: string }) => void;
  addEventListener: (type: string, listener: (event: { status?: string }) => void) => void;
  language: string;
  FeatureVisibility: { Adaptive: string; Hidden: string; Visible: string };
  Coordinate: new (latitude: number, longitude: number) => MapKitCoordinate;
  CoordinateSpan: new (latitudeDelta: number, longitudeDelta: number) => unknown;
  CoordinateRegion: new (center: MapKitCoordinate, span: unknown) => MapKitRegion;
  Padding: new (top: number, right: number, bottom: number, left: number) => unknown;
  Style: new (options: { lineWidth?: number; strokeColor?: string; lineCap?: string; lineJoin?: string }) => unknown;
  PolylineOverlay: new (points: MapKitCoordinate[], options?: { style?: unknown }) => MapKitOverlay;
  MarkerAnnotation: new (
    coordinate: MapKitCoordinate,
    options?: {
      title?: string;
      subtitle?: string;
      color?: string;
      callout?: { calloutContentForAnnotation?: () => HTMLElement };
    },
  ) => MapKitAnnotation;
  Map: {
    new (
      container: HTMLElement,
      options?: {
        colorScheme?: string;
        showsCompass?: string;
        showsScale?: string;
        showsZoomControl?: boolean;
        showsMapTypeControl?: boolean;
        showsPointsOfInterest?: boolean;
      },
    ): MapKitMap;
    ColorSchemes: { Light: string; Dark: string };
  };
  Search: new (options?: {
    region?: MapKitRegion;
    language?: string;
  }) => {
    search: (
      query: string,
      callback: (
        error: Error | null,
        data?: { places?: { coordinate: MapKitCoordinate; region?: MapKitRegion }[] },
      ) => void,
    ) => void;
  };
  Geocoder: new (options?: {
    language?: string;
  }) => {
    lookup: (
      query: string,
      callback: (
        error: Error | null,
        data?: { results?: { coordinate: MapKitCoordinate; region?: MapKitRegion }[] },
      ) => void,
    ) => void;
  };
  Directions: {
    new (options?: {
      language?: string;
    }): {
      route: (
        request: { origin: MapKitCoordinate; destination: MapKitCoordinate; transportType?: string },
        callback: (
          error: Error | null,
          data?: { routes?: { polyline?: { points?: MapKitCoordinate[] }; path?: MapKitCoordinate[][] }[] },
        ) => void,
      ) => void;
    };
    Transport: { Automobile: string; Walking: string; Transit?: string };
  };
};

declare global {
  interface Window {
    mapkit?: MapKitGlobal;
  }
}

const MAPKIT_SCRIPT_URL = 'https://cdn.apple-mapkit.com/mk/5.x.x/mapkit.js';
const GEO_CACHE_KEY = 'agentdeck-map-geo-v1';
const GEO_CACHE_LIMIT = 200;

export const isPosition = (value: unknown): value is Position =>
  Array.isArray(value) && value.length >= 2 && value.every((n) => typeof n === 'number' && Number.isFinite(n));

export const readGeoCache = (): Record<string, Position> => {
  try {
    return JSON.parse(localStorage.getItem(GEO_CACHE_KEY) || '{}') as Record<string, Position>;
  } catch {
    return {};
  }
};

export const writeGeoCache = (cache: Record<string, Position>) => {
  try {
    const keys = Object.keys(cache);
    if (keys.length > GEO_CACHE_LIMIT) {
      for (const key of keys.slice(0, keys.length - GEO_CACHE_LIMIT)) {
        delete cache[key];
      }
    }
    localStorage.setItem(GEO_CACHE_KEY, JSON.stringify(cache));
  } catch {}
};

const distanceMeters = ([lng1, lat1]: Position, [lng2, lat2]: Position) => {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

let mapkitPromise: Promise<MapKitGlobal> | undefined;
let mapkitInitialized = false;

export const loadMapKit = (
  token: string,
  language: string,
  onError: (message: string) => void,
): Promise<MapKitGlobal> => {
  if (!token) return Promise.reject(new Error('Missing MapKit JS token'));
  if (!mapkitPromise) {
    mapkitPromise = new Promise<MapKitGlobal>((resolve, reject) => {
      if (window.mapkit) return resolve(window.mapkit);
      const timer = setTimeout(() => reject(new Error('MapKit JS script timeout')), 8000);
      const script = document.createElement('script');
      script.src = MAPKIT_SCRIPT_URL;
      script.crossOrigin = 'anonymous';
      script.async = true;
      script.onload = () => {
        clearTimeout(timer);
        if (window.mapkit) resolve(window.mapkit);
        else reject(new Error('MapKit JS global missing'));
      };
      script.onerror = () => {
        clearTimeout(timer);
        reject(new Error('Failed to load MapKit JS'));
      };
      document.head.append(script);
    }).catch((err) => {
      mapkitPromise = undefined;
      throw err;
    });
  }
  return mapkitPromise.then((mk) => {
    if (!mapkitInitialized) {
      mapkitInitialized = true;
      mk.addEventListener('error', (event) => {
        onError(`MapKit error: ${event?.status || 'unknown'}`);
      });
      mk.init({
        authorizationCallback: (done) => done(token),
        language,
      });
    } else if (language) {
      mk.language = language;
    }
    return mk;
  });
};

export const searchRegion = (
  mk: MapKitGlobal,
  regionName: string,
  language: string,
): Promise<MapKitRegion | undefined> =>
  new Promise((resolve) => {
    const geocoder = new mk.Geocoder({ language });
    geocoder.lookup(regionName, (_err, data) => {
      const hit = data?.results?.[0];
      if (hit?.region) return resolve(hit.region);
      if (hit?.coordinate) return resolve(new mk.CoordinateRegion(hit.coordinate, new mk.CoordinateSpan(0.3, 0.3)));
      resolve(undefined);
    });
  });

export const resolveQuery = async (
  mk: MapKitGlobal,
  query: string,
  regionName: string | undefined,
  region: MapKitRegion | undefined,
  language: string,
  cache: Record<string, Position>,
): Promise<Position | undefined> => {
  const fullQuery = regionName && !query.includes(regionName) ? `${regionName} ${query}` : query;
  const cacheKey = `${regionName || ''}\0${query}`;
  const cached = cache[cacheKey];
  if (isPosition(cached)) return cached;

  const fromSearch = await new Promise<Position | undefined>((resolve) => {
    const search = new mk.Search({ region, language });
    search.search(fullQuery, (_err, data) => {
      const coord = data?.places?.[0]?.coordinate;
      resolve(coord ? [coord.longitude, coord.latitude] : undefined);
    });
  });
  if (fromSearch) {
    cache[cacheKey] = fromSearch;
    return fromSearch;
  }

  const fromGeocoder = await new Promise<Position | undefined>((resolve) => {
    const geocoder = new mk.Geocoder({ language });
    geocoder.lookup(fullQuery, (_err, data) => {
      const coord = data?.results?.[0]?.coordinate;
      resolve(coord ? [coord.longitude, coord.latitude] : undefined);
    });
  });
  if (fromGeocoder) {
    cache[cacheKey] = fromGeocoder;
  }
  return fromGeocoder;
};

export const routeSegment = (
  mk: MapKitGlobal,
  from: Position,
  to: Position,
  mode: MapRoute['mode'],
  language: string,
): Promise<MapKitCoordinate[]> => {
  const origin = new mk.Coordinate(from[1], from[0]);
  const destination = new mk.Coordinate(to[1], to[0]);
  const fallback = [origin, destination];

  const transportType =
    mode === 'walking'
      ? mk.Directions.Transport.Walking
      : mode === 'driving'
        ? mk.Directions.Transport.Automobile
        : mode === 'transit' && mk.Directions.Transport.Transit
          ? mk.Directions.Transport.Transit
          : distanceMeters(from, to) <= 3000
            ? mk.Directions.Transport.Walking
            : mk.Directions.Transport.Automobile;

  const directions = new mk.Directions({ language });
  return new Promise((resolve) => {
    directions.route({ origin, destination, transportType }, (error, data) => {
      const route = data?.routes?.[0];
      const points = route?.polyline?.points || route?.path?.flat();
      if (!error && points?.length) return resolve(points);
      if (mode === 'transit' && transportType !== mk.Directions.Transport.Automobile) {
        directions.route({ origin, destination, transportType: mk.Directions.Transport.Automobile }, (_e2, d2) => {
          const r2 = d2?.routes?.[0];
          const p2 = r2?.polyline?.points || r2?.path?.flat();
          resolve(p2?.length ? p2 : fallback);
        });
        return;
      }
      resolve(fallback);
    });
  });
};
