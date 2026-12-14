import type { Map as MapLibreMap } from 'maplibre-gl';
import { i18n } from 'src/i18n';
import {
  APPLE_MAP_EMBED_URL,
  fetchAmapResolved,
  getAppleLang,
  hasCoordinates,
  isChinaMap,
  isDarkTheme,
  MAP_TIMEOUT_MS,
  type MapData,
  mapTitle,
  openExternalMap,
  parseMap,
  type ResolvedPlace,
} from 'src/lib/map';
import { createMapLibre, loadMapLibre, MAPLIBRE_BASE } from 'src/lib/maplibre';
import { icons } from 'src/styles/icons';
import { agentDeckTheme, pageStyle } from 'src/styles/theme';

type MapEngine = 'amap' | 'apple' | 'osm';

const mapPageStyle = css`
  :scope .map,
  :scope .apple-frame {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border: 0;
    color: ${agentDeckTheme.primaryColor};
    background-color: ${agentDeckTheme.lightBackgroundColor};
  }
  :scope .maplibregl-popup-content {
    border-radius: ${agentDeckTheme.smallRound};
    background: ${agentDeckTheme.lightBackgroundColor};
    color: ${agentDeckTheme.textColor};
    font: inherit;
    font-size: ${agentDeckTheme.fontSizeSm};
  }
  :scope .maplibregl-popup-tip {
    display: none;
  }
  :scope .maplibregl-popup-content strong {
    color: ${agentDeckTheme.highlightColor};
  }
  :scope .deck-amap-label {
    padding: 2px 6px;
    border-radius: ${agentDeckTheme.smallRound};
    background: ${agentDeckTheme.lightBackgroundColor};
    color: ${agentDeckTheme.highlightColor};
    font-size: ${agentDeckTheme.fontSizeXs};
    font-weight: 600;
    line-height: 1.3;
    white-space: nowrap;
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.2);
    pointer-events: none;
  }
`;

@customElement('deck-map-page')
@adoptedStyle(pageStyle)
@adoptedStyle(mapPageStyle)
export class DeckMapPageElement extends GemElement {
  @property source = '';

  #mapRef = createRef<HTMLDivElement>();
  #frameRef = createRef<HTMLIFrameElement>();
  #resolved?: ResolvedPlace[];
  #state = createState({
    entered: false,
    engine: '' as '' | MapEngine,
    loaded: false,
    error: '',
    revision: 0,
  });

  #preferredEngine = (): MapEngine => {
    const data = this.#data;
    return data && isChinaMap(data) ? 'amap' : 'apple';
  };

  #retry = () => {
    this.#resolved = undefined;
    this.#state({ engine: this.#preferredEngine(), loaded: false, error: '', revision: this.#state.revision + 1 });
  };

  @memo((i) => [i.source])
  get #data() {
    return parseMap(this.source);
  }

  #fallbackToOsm = (reason: string) => {
    const data = this.#data;
    if (data && hasCoordinates(data)) {
      this.#state({ engine: 'osm', loaded: false, error: '' });
    } else {
      this.#state({ error: reason || i18n.get('map.unavailable') });
    }
  };

  #bindPopups = async (instance: MapLibreMap) => {
    const { Popup } = await loadMapLibre();
    instance.on('click', 'deck-marker', ({ features, lngLat }) => {
      const { name = '', description = '' } = features?.[0]?.properties || {};
      if (!name && !description) return;
      const content = document.createElement('div');
      if (name) content.append(Object.assign(document.createElement('strong'), { textContent: name }));
      if (description) content.append(Object.assign(document.createElement('div'), { textContent: description }));
      new Popup({ closeButton: false }).setLngLat(lngLat).setDOMContent(content).addTo(instance);
    });
  };

  // Global locations: Apple MapKit JS inside the website `/map` iframe (direct, no proxy).
  @effect((i) => [i.#state.entered, i.#state.engine, i.#state.revision])
  #connectApple = () => {
    const data = this.#data;
    if (!this.#state.entered || this.#state.engine !== 'apple' || !data) return;

    let settled = false;
    const sendRender = () => {
      const frame = this.#frameRef.value;
      if (!frame?.contentWindow) return;
      const accent = getComputedStyle(frame).color || '#007aff';
      frame.contentWindow.postMessage(
        {
          type: 'render',
          data,
          theme: isDarkTheme() ? 'dark' : 'light',
          lang: getAppleLang(),
          accent,
        },
        new URL(APPLE_MAP_EMBED_URL).origin,
      );
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.#fallbackToOsm(message);
    };

    const timer = setTimeout(() => fail('Apple Maps timeout'), MAP_TIMEOUT_MS);

    const onMessage = (event: MessageEvent) => {
      if (event.source !== this.#frameRef.value?.contentWindow) return;
      const payload = event.data as { type?: string; message?: string; resolved?: ResolvedPlace[] } | undefined;
      if (!payload?.type) return;
      if (payload.type === 'ready') {
        sendRender();
      } else if (payload.type === 'loaded') {
        settled = true;
        clearTimeout(timer);
        this.#resolved = payload.resolved;
        this.#state({ loaded: true, error: '' });
      } else if (payload.type === 'error') {
        fail(payload.message || 'Apple Maps unavailable');
      }
    };

    addEventListener('message', onMessage);
    return () => {
      settled = true;
      clearTimeout(timer);
      removeEventListener('message', onMessage);
    };
  };

  // China locations: resolve POI & real road routes via Amap Web API, then render on Amap Chinese tiles in MapLibre.
  @effect((i) => [i.#state.entered, i.#state.engine, i.#state.revision])
  #createAmap = () => {
    const data = this.#data;
    if (!this.#state.entered || this.#state.engine !== 'amap' || !data) return;

    let map: MapLibreMap | undefined;
    let disposed = false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MAP_TIMEOUT_MS);

    (async () => {
      const resolved = await fetchAmapResolved(data, controller.signal);
      clearTimeout(timer);
      if (disposed) return;

      const container = this.#mapRef.value;
      if (!container) return;

      const amapData: MapData = {
        title: data.title,
        markers: resolved.markers,
        routes: resolved.routes.map((r) => ({ name: r.name, track: r.coordinates })),
      };

      const instance = await createMapLibre(container, amapData, {
        basemap: 'amap',
        attributionControl: { compact: true },
      });
      if (disposed) return instance.remove();
      map = instance;
      instance.on('error', ({ error }) => !instance.loaded() && this.#fallbackToOsm(error.message));
      instance.once('load', () => this.#state({ loaded: true, error: '' }));
      await this.#bindPopups(instance);
    })().catch((error) => {
      clearTimeout(timer);
      if (!disposed) this.#fallbackToOsm(error instanceof Error ? error.message : String(error));
    });

    return () => {
      disposed = true;
      clearTimeout(timer);
      controller.abort();
      map?.remove();
    };
  };

  // OSM fallback via MapLibre + OpenFreeMap.
  @effect((i) => [i.#state.entered, i.#state.engine, i.#state.revision])
  #createOsm = () => {
    const data = this.#data;
    if (!this.#state.entered || this.#state.engine !== 'osm' || !data) return;
    let map: MapLibreMap | undefined;
    let disposed = false;
    (async () => {
      const container = this.#mapRef.value;
      if (!container) return;
      const instance = await createMapLibre(container, data, {
        basemap: 'osm',
        attributionControl: { compact: true },
      });
      if (disposed) return instance.remove();
      map = instance;
      instance.on('error', ({ error }) => !instance.loaded() && this.#state({ error: error.message }));
      instance.once('load', () => this.#state({ loaded: true }));
      await this.#bindPopups(instance);
    })().catch((error) => this.#state({ error: String(error) }));
    return () => {
      disposed = true;
      map?.remove();
    };
  };

  @template()
  #render = () => {
    const { entered, engine, loaded, error } = this.#state;
    return html`
      <link rel="stylesheet" href=${`${MAPLIBRE_BASE}maplibre-gl.css`} />
      <tap-page
        class="bg-bg text-text"
        .trackVisibility=${false}
        @full-show=${() => this.#state({ entered: true, engine: this.#preferredEngine() })}
      >
        <tap-navbar slot="header" title=${mapTitle(this.#data)} back default-back>
          <tap-use
            v-if=${!!this.#data}
            slot="right"
            role="button"
            aria-label=${i18n.get('map.open')}
            .element=${icons.outward}
            @click=${() => openExternalMap(this.#data, this.#resolved)}
          ></tap-use>
        </tap-navbar>
        <main class="relative h-full overflow-hidden">
          <iframe
            v-if=${entered && engine === 'apple' && !error}
            class="apple-frame"
            title=${mapTitle(this.#data)}
            src=${APPLE_MAP_EMBED_URL}
            ${this.#frameRef}
          ></iframe>
          <div v-if=${engine === 'amap' || engine === 'osm'} class="map" ${this.#mapRef}></div>
          <deck-loading
            v-if=${!loaded && !error}
            class="absolute inset-x-0 top-0"
            label=${i18n.get('map.loading')}
          ></deck-loading>
          <deck-error
            v-if=${!!error}
            class="absolute inset-x-0 top-0"
            heading=${i18n.get('map.unavailable')}
            error=${error}
            @retry=${this.#retry}
          ></deck-error>
        </main>
        <footer slot="footer"></footer>
      </tap-page>
    `;
  };
}
