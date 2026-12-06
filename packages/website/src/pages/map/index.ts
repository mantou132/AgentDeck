import {
  isPosition,
  loadMapKit,
  type MapKitAnnotation,
  type MapKitCoordinate,
  type MapKitGlobal,
  type MapKitMap,
  type MapKitOverlay,
  readGeoCache,
  resolveQuery,
  routeSegment,
  searchRegion,
  writeGeoCache,
} from './_mapkit';
import type { MapFrameMessage, MapParentMessage, Position, ResolvedPlace } from './_protocol';

const style = css`
  :scope {
    display: block;
    position: relative;
    width: 100%;
    height: 100dvh;
    overflow: hidden;
    background: transparent;
  }
  .map {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .status {
    position: absolute;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    padding: 8px 14px;
    border-radius: 8px;
    background: rgb(220 38 38 / 0.9);
    color: #fff;
    font: 13px/1.4 -apple-system, BlinkMacSystemFont, sans-serif;
    z-index: 10;
  }
  .callout {
    max-width: 240px;
    padding: 8px 10px;
    font: 13px/1.4 -apple-system, BlinkMacSystemFont, sans-serif;
    color: #1c1c1e;
  }
  .callout strong {
    display: block;
    font-weight: 600;
    margin-bottom: 2px;
  }
  @media (prefers-color-scheme: dark) {
    .callout {
      color: #f2f2f7;
    }
  }
`;

const postToParent = (message: MapFrameMessage) => {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(message, '*');
  }
};

@page<Record<string, never>, { token: string }>({
  title: () => 'Map · AgentDeck',
  meta: () => ({ robots: 'noindex' }),
})
@adoptedStyle(style)
export default class MapPage extends GemElement {
  @property data?: { token: string };

  #containerRef = createRef<HTMLDivElement>();
  #state = createState({ error: '' });
  #map?: MapKitMap;
  #annotations: MapKitAnnotation[] = [];
  #overlays: MapKitOverlay[] = [];
  #renderToken = 0;

  #createMapInstance = (mk: MapKitGlobal, container: HTMLElement, theme: 'light' | 'dark') =>
    new mk.Map(container, {
      colorScheme: theme === 'dark' ? mk.Map.ColorSchemes.Dark : mk.Map.ColorSchemes.Light,
      showsCompass: mk.FeatureVisibility.Adaptive,
      showsScale: mk.FeatureVisibility.Adaptive,
      showsZoomControl: false,
      showsMapTypeControl: false,
      showsPointsOfInterest: true,
    });

  #renderMap = async ({ data, theme, lang, accent = '#007aff' }: MapParentMessage) => {
    const seq = ++this.#renderToken;
    const container = this.#containerRef.value;
    if (!container) return;
    const token = this.data?.token || '';
    const language = lang || 'en-US';

    try {
      this.#state({ error: '' });
      const mk = await loadMapKit(token, language, (message) => {
        this.#state({ error: message });
        postToParent({ type: 'error', message });
      });
      if (seq !== this.#renderToken) return;

      if (!this.#map) {
        this.#map = this.#createMapInstance(mk, container, theme);
      } else {
        this.#map.colorScheme = theme === 'dark' ? mk.Map.ColorSchemes.Dark : mk.Map.ColorSchemes.Light;
        if (this.#annotations.length) this.#map.removeAnnotations(this.#annotations);
        if (this.#overlays.length) this.#map.removeOverlays(this.#overlays);
        this.#annotations = [];
        this.#overlays = [];
      }

      const map = this.#map;
      const geoCache = readGeoCache();
      let cacheDirty = false;
      const region = data.region ? await searchRegion(mk, data.region, language) : undefined;
      if (seq !== this.#renderToken) return;

      const resolvedPlaces: ResolvedPlace[] = [];
      const annotations: MapKitAnnotation[] = [];
      const overlays: MapKitOverlay[] = [];
      const allCoords: MapKitCoordinate[] = [];

      const resolveOne = async (item: { name?: string; query?: string; coordinates?: Position }) => {
        if (isPosition(item.coordinates)) return item.coordinates;
        const q = item.query || item.name;
        if (!q) return undefined;
        const before = Object.keys(geoCache).length;
        const pos = await resolveQuery(mk, q, data.region, region, language, geoCache);
        if (Object.keys(geoCache).length !== before) cacheDirty = true;
        return pos;
      };

      const markers = data.markers || [];
      const markerPositions = await Promise.all(markers.map((marker) => resolveOne(marker)));
      if (seq !== this.#renderToken) return;

      markers.forEach((marker, index) => {
        const pos = markerPositions[index];
        if (!pos) return;
        const coord = new mk.Coordinate(pos[1], pos[0]);
        allCoords.push(coord);
        resolvedPlaces.push({ name: marker.name, query: marker.query, coordinates: pos });

        const options: ConstructorParameters<MapKitGlobal['MarkerAnnotation']>[1] = {
          title: marker.name || marker.query || '',
          color: accent,
        };
        if (marker.description) {
          options.callout = {
            calloutContentForAnnotation: () => {
              const el = document.createElement('div');
              el.className = 'callout';
              if (marker.name) {
                const strong = document.createElement('strong');
                strong.textContent = marker.name;
                el.append(strong);
              }
              const desc = document.createElement('div');
              desc.textContent = marker.description || '';
              el.append(desc);
              return el;
            },
          };
        }
        annotations.push(new mk.MarkerAnnotation(coord, options));
      });

      const lineStyle = new mk.Style({
        lineWidth: 5,
        strokeColor: accent,
        lineCap: 'round',
        lineJoin: 'round',
      });

      for (const route of data.routes || []) {
        if (route.stops?.length) {
          const stopPositions = (
            await Promise.all(route.stops.map((stop) => (isPosition(stop) ? stop : resolveOne({ query: stop }))))
          ).filter((pos): pos is Position => !!pos);
          if (seq !== this.#renderToken) return;
          if (stopPositions.length >= 2) {
            const segments = await Promise.all(
              stopPositions
                .slice(0, -1)
                .map((from, i) => routeSegment(mk, from, stopPositions[i + 1], route.mode, language)),
            );
            if (seq !== this.#renderToken) return;
            const path = segments.flat();
            if (path.length >= 2) {
              overlays.push(new mk.PolylineOverlay(path, { style: lineStyle }));
              allCoords.push(...path);
            }
          }
          if (!resolvedPlaces.length && stopPositions.length) {
            for (const [i, stop] of route.stops.entries()) {
              const pos = stopPositions[i];
              if (pos) resolvedPlaces.push({ query: typeof stop === 'string' ? stop : undefined, coordinates: pos });
            }
          }
        } else if (route.track?.length) {
          const valid = route.track.filter(isPosition);
          if (valid.length >= 2) {
            const coords = valid.map(([lng, lat]) => new mk.Coordinate(lat, lng));
            overlays.push(new mk.PolylineOverlay(coords, { style: lineStyle }));
            allCoords.push(...coords);
          }
        }
      }

      if (cacheDirty) writeGeoCache(geoCache);
      if (!annotations.length && !overlays.length) {
        postToParent({ type: 'error', message: 'No locations could be resolved' });
        return;
      }

      if (annotations.length) map.addAnnotations(annotations);
      if (overlays.length) map.addOverlays(overlays);
      this.#annotations = annotations;
      this.#overlays = overlays;

      const items = [...annotations, ...overlays];
      if (annotations.length === 1 && !overlays.length && allCoords.length === 1) {
        map.region = new mk.CoordinateRegion(allCoords[0], new mk.CoordinateSpan(0.012, 0.012));
      } else {
        map.showItems(items, { animate: false, padding: new mk.Padding(48, 48, 48, 48) });
      }

      postToParent({ type: 'loaded', resolved: resolvedPlaces });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#state({ error: message });
      postToParent({ type: 'error', message });
    }
  };

  #renderDefault = async () => {
    const container = this.#containerRef.value;
    if (!container) return;
    const token = this.data?.token || '';
    const language = navigator.language || 'zh-CN';
    const theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    try {
      const mk = await loadMapKit(token, language, (message) => this.#state({ error: message }));
      if (!this.#map) {
        this.#map = this.#createMapInstance(mk, container, theme);
        this.#map.region = new mk.CoordinateRegion(
          new mk.Coordinate(31.2397, 121.4998),
          new mk.CoordinateSpan(0.08, 0.08),
        );
      }
    } catch (error) {
      this.#state({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  @mounted()
  #init = () => {
    const onMessage = (event: MessageEvent) => {
      const payload = event.data as MapParentMessage | undefined;
      if (payload?.type === 'render' && payload.data) {
        this.#renderMap(payload);
      }
    };
    addEventListener('message', onMessage);
    if (window.parent === window) {
      this.#renderDefault();
    } else {
      postToParent({ type: 'ready' });
    }
    return () => {
      removeEventListener('message', onMessage);
      this.#map?.destroy();
      this.#map = undefined;
    };
  };

  @template()
  #render = () => html`
    <div class="map" ${this.#containerRef}></div>
    <div class="status" v-if=${!!this.#state.error && window.parent === window}>${this.#state.error}</div>
  `;
}
