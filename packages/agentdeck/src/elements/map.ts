import type { Map as MapLibreMap } from 'maplibre-gl';
import { i18n } from 'src/i18n';
import {
  buildAmapSnapshotUrl,
  buildAppleSnapshotUrl,
  hasCoordinates,
  isChinaMap,
  isZhLocale,
  MAP_TIMEOUT_MS,
  mapTitle,
  parseMap,
} from 'src/lib/map';
import { createMapLibre, getMapTheme, MAPLIBRE_BASE } from 'src/lib/maplibre';
import { openMap } from 'src/navigation';
import { icons } from 'src/styles/icons';
import { agentDeckTheme } from 'src/styles/theme';

type SnapshotProvider = 'amap' | 'apple' | 'osm';
type SnapshotEntry = {
  src: string;
  provider: SnapshotProvider;
};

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
