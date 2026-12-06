import type { Map as MapLibreMap } from 'maplibre-gl';
import { i18n } from 'src/i18n';
import {
  APPLE_MAP_EMBED_URL,
  buildAmapSnapshotUrl,
  buildAppleSnapshotUrl,
  fetchAmapResolved,
  getAppleLang,
  hasCoordinates,
  isChinaMap,
  isDarkTheme,
  isZhLocale,
  MAP_TIMEOUT_MS,
  type MapData,
  mapTitle,
  openExternalMap,
  parseMap,
  type ResolvedPlace,
} from 'src/lib/map';
import { createMapLibre, getMapTheme, loadMapLibre, MAPLIBRE_BASE } from 'src/lib/maplibre';
import { openMap } from 'src/navigation';
import { icons } from 'src/styles/icons';
import { agentDeckTheme, pageStyle } from 'src/styles/theme';

type SnapshotProvider = 'amap' | 'apple' | 'osm';
type SnapshotEntry = {
  src: string;
  provider: SnapshotProvider;
};

type MapEngine = 'amap' | 'apple' | 'osm';

const snapshotKey = (source: string) => `${getMapTheme()}:${isZhLocale() ? 'zh' : 'en'}:${source}`;

/** Card snapshots by source: avoids holding WebGL contexts and caches remote snapshot URLs. */
const snapshots = new Map<string, SnapshotEntry>();

const cardStyle = css`
  :host {
    position: relative;
    display: block;
    box-sizing: border-box;
    overflow: hidden;
  }
  .card {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    width: 100%;
    height: 12rem;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .view {
    position: relative;
    flex: 1;
    height: 0;
  }
  .map {
    color: ${agentDeckTheme.primaryColor};
    background-color: ${agentDeckTheme.lightBackgroundColor};
  }
  .map,
  .shot {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .shot {
    object-fit: cover;
  }
  .placeholder {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    background: ${agentDeckTheme.lightBackgroundColor};
    color: ${agentDeckTheme.describeColor};
    font-size: ${agentDeckTheme.fontSizeXs};
  }
  .placeholder tap-use {
    width: 1.25rem;
  }
  .attribution {
    position: absolute;
    right: 0.25rem;
    bottom: 0.125rem;
    color: ${agentDeckTheme.describeColor};
    font-size: 10px;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.625rem 0.75rem;
    border-top: ${agentDeckTheme.borderWidth} solid ${agentDeckTheme.borderColor};
    background: ${agentDeckTheme.lightBackgroundColor};
  }
  .bar tap-use {
    flex-shrink: 0;
    width: 1.5rem;
    color: ${agentDeckTheme.primaryColor};
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: ${agentDeckTheme.highlightColor};
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .open {
    flex-shrink: 0;
    color: ${agentDeckTheme.primaryStrongColor};
    font-size: ${agentDeckTheme.fontSizeXs};
    font-weight: 600;
  }
  pre {
    margin: 0;
    padding: 0.75rem;
    overflow: auto;
    font-family: ${agentDeckTheme.codeFont};
    font-size: ${agentDeckTheme.fontSizeXs};
  }
`;

@customElement('deck-map')
@adoptedStyle(cardStyle)
@shadow()
export class DeckMapElement extends GemElement {
  @attribute source: string;

  #mapRef = createRef<HTMLDivElement>();
  #state = createState({
    shot: '',
    provider: 'apple' as SnapshotProvider,
    error: false,
  });

  @memo((i) => [i.source])
  get #data() {
    return parseMap(this.source);
  }

  // China locations use Amap static maps; global locations use Apple Web Snapshots; both fall back to OSM.
  @effect((i) => [i.source])
  #snapshot = () => {
    const data = this.#data;
    const key = snapshotKey(this.source);
    const cached = snapshots.get(key);
    this.#state({ shot: cached?.src || '', provider: cached?.provider || 'apple', error: false });
    if (!data || cached) return;

    let map: MapLibreMap | undefined;
    let disposed = false;
    let remoteTimer: ReturnType<typeof setTimeout> | undefined;
    let probeImg: HTMLImageElement | undefined;

    const renderOsmFallback = async () => {
      if (disposed) return;
      if (!hasCoordinates(data)) {
        this.#state({ error: true });
        return;
      }
      const container = this.#mapRef.value;
      if (!container) return;
      let instance: MapLibreMap;
      try {
        instance = await createMapLibre(container, data, {
          basemap: 'osm',
          interactive: false,
          attributionControl: false,
          canvasContextAttributes: { preserveDrawingBuffer: true },
        });
      } catch {
        return this.#state({ error: true });
      }
      if (disposed) return instance.remove();
      map = instance;
      instance.on('error', () => !instance.loaded() && this.#state({ error: true }));
      instance.once('load', () =>
        instance.once('idle', () => {
          const shot = instance.getCanvas().toDataURL('image/jpeg', 0.9);
          snapshots.set(key, { src: shot, provider: 'osm' });
          this.#state({ shot, provider: 'osm' });
          instance.remove();
          map = undefined;
        }),
      );
    };

    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();

      const primaryProvider: SnapshotProvider = isChinaMap(data) ? 'amap' : 'apple';
      const snapshotUrl = primaryProvider === 'amap' ? buildAmapSnapshotUrl(data) : buildAppleSnapshotUrl(data);
      if (!snapshotUrl) {
        renderOsmFallback();
        return;
      }

      const img = new Image();
      probeImg = img;
      let settled = false;
      const fallback = () => {
        if (settled || disposed) return;
        settled = true;
        clearTimeout(remoteTimer);
        img.onload = null;
        img.onerror = null;
        renderOsmFallback();
      };
      remoteTimer = setTimeout(fallback, MAP_TIMEOUT_MS);
      img.onload = () => {
        if (settled || disposed) return;
        settled = true;
        clearTimeout(remoteTimer);
        snapshots.set(key, { src: snapshotUrl, provider: primaryProvider });
        this.#state({ shot: snapshotUrl, provider: primaryProvider });
      };
      img.onerror = fallback;
      img.src = snapshotUrl;
    });
    observer.observe(this);

    return () => {
      disposed = true;
      clearTimeout(remoteTimer);
      if (probeImg) {
        probeImg.onload = null;
        probeImg.onerror = null;
      }
      observer.disconnect();
      map?.remove();
    };
  };

  @template()
  #render = () => {
    const data = this.#data;
    // Invalid JSON stays readable as the original block.
    if (!data) return html`<pre>${this.source}</pre>`;
    const { shot, provider, error } = this.#state;
    return html`
      <link rel="stylesheet" href=${`${MAPLIBRE_BASE}maplibre-gl.css`} />
      <button class="card" type="button" @click=${() => openMap(this.source)}>
        <div class="view">
          <div v-if=${!shot} class="map" ${this.#mapRef}></div>
          <img v-else class="shot" src=${shot} alt="" />
          <div v-if=${!shot} class="placeholder">
            <tap-use v-if=${!error} .element=${icons.loading}></tap-use>
            ${error ? i18n.get('map.unavailable') : i18n.get('map.loading')}
          </div>
          <span v-if=${!!shot && provider === 'osm'} class="attribution">© OpenStreetMap</span>
        </div>
        <div class="bar">
          <tap-use .element=${icons.mapPin}></tap-use>
          <div class="name">${mapTitle(data)}</div>
          <span class="open">${i18n.get('map.open')}</span>
        </div>
      </button>
    `;
  };
}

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
