import { APK_DOWNLOAD_URL, APP_STORE_URL, GOOGLE_PLAY_URL } from '../../elements/stores';
import { homePath } from '../../lib/site-links';
import type { SharedAppPageData } from './[id].server';

const style = css`
  :scope {
    display: flex;
    flex-direction: column;
    min-height: 100dvh;
    background: var(--bg);
    color: var(--text);
    touch-action: manipulation;
  }
  main {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 32px 20px 48px;
  }
  .stage {
    flex: 1;
    display: flex;
    flex-direction: column;
    height: 100dvh;
    overflow: hidden;
  }
  .topbar {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    height: 48px;
    padding: 0 12px;
    border-bottom: 1px solid var(--line);
    background: var(--surface, #fff);
  }
  .topbar-brand {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .topbar-icon {
    flex: 0 0 28px;
    width: 28px;
    height: 28px;
    border-radius: 7px;
    overflow: hidden;
    background: var(--bg);
    border: 1px solid var(--line);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 16px;
  }
  .topbar-icon img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .topbar-titles {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .topbar-name {
    font-size: 14px;
    font-weight: 600;
    line-height: 1.2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .topbar-sub {
    font-size: 11px;
    line-height: 1.2;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .topbar-cta {
    flex: 0 0 auto;
    height: 30px;
    padding: 0 12px;
    border: 0;
    border-radius: 999px;
    background: var(--text);
    color: var(--bg);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  .frame-wrap {
    position: relative;
    flex: 1;
    min-height: 0;
    background: #000;
  }
  .preview-frame {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border: 0;
    display: block;
    background: var(--bg);
  }
  .side-card {
    display: none;
  }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 20px;
    background: rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(4px);
  }
  .modal-backdrop .card {
    position: relative;
    max-height: calc(100dvh - 48px);
    overflow-y: auto;
    padding: 24px 20px;
  }
  .modal-backdrop .icon {
    width: 60px;
    height: 60px;
    margin-bottom: 12px;
    border-radius: 16px;
    font-size: 32px;
  }
  .modal-backdrop h1 {
    font-size: 20px;
  }
  .modal-backdrop .perks {
    margin-top: 16px;
    padding-top: 12px;
    gap: 6px;
    font-size: 12.5px;
  }
  .modal-close {
    position: absolute;
    top: 14px;
    right: 14px;
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: 999px;
    background: var(--bg);
    color: var(--muted);
    font-size: 18px;
    line-height: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  @media (min-width: 820px) {
    .stage {
      flex-direction: row;
      align-items: center;
      justify-content: center;
      gap: 48px;
      padding: 24px 32px;
    }
    .topbar {
      display: none;
    }
    .frame-wrap {
      flex: 0 0 auto;
      width: 390px;
      height: min(844px, calc(100dvh - 48px));
      border-radius: 36px;
      overflow: hidden;
      border: 6px solid var(--line);
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.16);
    }
    .side-card {
      display: block;
    }
  }
  .card {
    width: 100%;
    max-width: 420px;
    padding: 32px 24px;
    border: 1px solid var(--line);
    border-radius: 24px;
    background: var(--surface, #fff);
    text-align: center;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.06);
  }
  .icon {
    width: 76px;
    height: 76px;
    margin: 0 auto 18px;
    border-radius: 20px;
    background: var(--bg);
    border: 1px solid var(--line);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    font-size: 40px;
  }
  .icon img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 24px;
    line-height: 1.25;
  }
  .desc {
    margin: 0;
    color: var(--muted);
    font-size: 15px;
    line-height: 1.5;
  }
  .wechat-guide {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: rgba(0, 0, 0, 0.78);
    backdrop-filter: blur(4px);
    color: #fff;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    padding: 12px 20px;
  }
  .wechat-arrow {
    width: 72px;
    height: 72px;
    margin-right: 6px;
    color: #fff;
  }
  .wechat-guide-text {
    margin: 8px 4px 0;
    max-width: 240px;
    font-size: 16px;
    font-weight: 600;
    line-height: 1.5;
    text-align: right;
  }
  .actions {
    margin-top: 20px;
  }
  .open-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 48px;
    border-radius: 14px;
    background: var(--text);
    color: var(--bg);
    font-size: 16px;
    font-weight: 600;
    text-decoration: none;
    transition: opacity 0.15s;
  }
  .open-btn:hover {
    opacity: 0.88;
  }
  .secondary-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 44px;
    margin-top: 10px;
    border-radius: 14px;
    border: 1px solid var(--line);
    background: var(--bg);
    color: var(--text);
    font-size: 14px;
    font-weight: 600;
    text-decoration: none;
  }
  .install-hint {
    margin: 10px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
  }
  .aux-links {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    margin-top: 12px;
    color: var(--muted);
    font-size: 13px;
  }
  .aux-link {
    color: var(--muted);
    text-decoration: underline;
  }
  .stores {
    display: flex;
    justify-content: center;
    margin-top: 20px;
  }
  .stores app-stores {
    justify-content: center;
  }
  .perks {
    margin: 24px 0 0;
    padding: 16px 0 0;
    border-top: 1px solid var(--line);
    list-style: none;
    display: grid;
    gap: 8px;
    font-size: 13px;
    color: var(--muted);
    text-align: left;
  }
  .perks li::before {
    content: '✓ ';
    color: var(--text);
    font-weight: 600;
  }
  .home-link {
    display: inline-block;
    margin-top: 16px;
    color: var(--muted);
    font-size: 14px;
    text-decoration: underline;
  }
`;

function isImageUrl(icon?: string): boolean {
  return Boolean(icon && (icon.startsWith('data:image/') || icon.startsWith('https://')));
}

@page<{ id: string }, SharedAppPageData>({
  title: ({ data }) => (data?.meta ? `${data.meta.name} · AgentDeck` : 'AgentDeck'),
  meta: ({ data }) => {
    const title = data?.meta ? `${data.meta.name} · AgentDeck` : 'AgentDeck';
    const description = data?.meta?.description || i18n.get('shareAppDefaultDesc');
    const ogImage = data?.meta?.icon?.startsWith('https://') ? data.meta.icon : undefined;
    return {
      viewport: 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover',
      description,
      'og:title': title,
      'og:description': description,
      'og:type': 'website',
      ...(ogImage ? { 'og:image': ogImage } : {}),
    };
  },
})
@adoptedStyle(style)
export default class SharedAppPage extends GemElement {
  @property data?: SharedAppPageData;

  #state = createState({ showDownload: false, showWechatGuide: false, downloaded: false });

  get #isWeChat() {
    return typeof navigator !== 'undefined' && /MicroMessenger/i.test(navigator.userAgent);
  }

  get #mobilePlatform(): 'ios' | 'android' | null {
    if (typeof navigator === 'undefined') return null;
    const ua = navigator.userAgent;
    if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
    if (/Android/i.test(ua)) return 'android';
    return null;
  }

  get #mobileStoreUrl(): string | null {
    const platform = this.#mobilePlatform;
    if (platform === 'ios') return APP_STORE_URL;
    if (platform === 'android') return GOOGLE_PLAY_URL;
    return null;
  }

  get #downloadStorageKey() {
    return `share_app_downloaded:${this.data?.id || ''}`;
  }

  #readDownloadState(): 'pending' | 'done' | null {
    try {
      const value = sessionStorage.getItem(this.#downloadStorageKey);
      return value === 'pending' || value === 'done' ? value : null;
    } catch {
      return null;
    }
  }

  #writeDownloadState(value: 'pending' | 'done') {
    try {
      sessionStorage.setItem(this.#downloadStorageKey, value);
    } catch {
      // ignore storage errors in restricted webviews
    }
  }

  #recordPendingDownload = () => {
    const id = this.data?.id;
    const os = this.#mobilePlatform;
    if (!id || !os) return;
    const screenSize =
      typeof screen !== 'undefined'
        ? `${Math.min(screen.width, screen.height)}x${Math.max(screen.width, screen.height)}`
        : '';
    fetch('/api/share-pending', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, name: this.data?.meta?.name, os, screen: screenSize }),
      keepalive: true,
    }).catch(() => {});
  };

  #markDownloaded = () => {
    this.#recordPendingDownload();
    this.#writeDownloadState('pending');
    this.#state({ downloaded: true });
  };

  #closeDownload = () => {
    if (this.#state.downloaded) {
      this.#writeDownloadState('done');
    }
    this.#state({ showDownload: false });
  };

  #handleTopbarAction = () => {
    if (this.#isWeChat) {
      if (typeof location !== 'undefined' && location.hash !== '#open') {
        history.replaceState(null, '', `${location.pathname}${location.search}#open`);
      }
      this.#state({ showDownload: false, showWechatGuide: true });
      return;
    }
    this.#state({ showDownload: true });
  };

  @mounted()
  #initPage = () => {
    const saved = this.#readDownloadState();
    const fromWechat = typeof location !== 'undefined' && !this.#isWeChat && location.hash === '#open';
    if (fromWechat) {
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    }
    if (fromWechat || saved === 'pending') {
      this.#state({ showDownload: true, downloaded: saved !== null });
    } else if (saved === 'done') {
      this.#state({ downloaded: true });
    }

    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!meta) return;
    const prev = meta.content;
    meta.content = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover';
    return () => {
      meta.content = prev;
    };
  };

  #renderCard = (id: string, meta: NonNullable<SharedAppPageData['meta']>, closable = false) => {
    const storeUrl = this.#mobileStoreUrl;
    const isAndroid = this.#mobilePlatform === 'android';
    const deepLink = `agentdeck://a/${encodeURIComponent(id)}`;

    return html`
      <div class="card" @click=${(e: Event) => e.stopPropagation()}>
        <button
          v-if=${closable}
          type="button"
          class="modal-close"
          aria-label=${i18n.get('shareAppClose')}
          @click=${this.#closeDownload}
        >
          ×
        </button>
        <div class="icon">
          ${isImageUrl(meta.icon) ? html`<img src=${meta.icon} alt=${meta.name} />` : meta.icon || '📱'}
        </div>
        <h1>${meta.name}</h1>
        <p class="desc" v-if=${!closable && Boolean(meta.description)}>${meta.description}</p>
        ${
          closable && storeUrl
            ? html`
                <div class="actions">
                  ${
                    this.#state.downloaded
                      ? html`
                          <a class="open-btn" href=${deepLink}>${i18n.get('shareAppOpen')}</a>
                          <div class="aux-links">
                            <a class="aux-link" href=${storeUrl} @click=${this.#recordPendingDownload}>
                              ${i18n.get('shareAppRedownload')}
                            </a>
                            <span v-if=${isAndroid} aria-hidden="true">·</span>
                            <a
                              v-if=${isAndroid}
                              class="aux-link"
                              href=${APK_DOWNLOAD_URL}
                              @click=${this.#recordPendingDownload}
                            >
                              ${i18n.get('shareAppDownloadApkShort')}
                            </a>
                          </div>
                        `
                      : html`
                          <a class="open-btn" href=${storeUrl} @click=${this.#markDownloaded}>
                            ${i18n.get('shareAppStepDownload')}
                          </a>
                          <a class="secondary-btn" href=${deepLink}>${i18n.get('shareAppStepOpen')}</a>
                          <p class="install-hint">${i18n.get('shareAppInstallHint')}</p>
                          <div v-if=${isAndroid} class="aux-links">
                            <a class="aux-link" href=${APK_DOWNLOAD_URL} @click=${this.#markDownloaded}>
                              ${i18n.get('shareAppDownloadApk')}
                            </a>
                          </div>
                        `
                  }
                </div>
              `
            : html`
                <div class="stores">
                  <app-stores></app-stores>
                </div>
              `
        }
        <ul class="perks">
          <li>${i18n.get('shareAppPerkAi')}</li>
          <li>${i18n.get('shareAppPerkOffline')}</li>
          <li>${i18n.get('shareAppPerkNoPair')}</li>
        </ul>
      </div>
    `;
  };

  @template()
  #render = () => {
    const meta = this.data?.meta;
    const id = this.data?.id || '';
    const previewUrl = this.data?.previewUrl || '';

    if (!meta) {
      return html`
        <main>
          <div class="card">
            <div class="icon">📦</div>
            <h1>${i18n.get('shareAppNotFoundTitle')}</h1>
            <p class="desc">${i18n.get('shareAppNotFoundDesc')}</p>
            <dy-link class="home-link" path=${homePath}>${i18n.get('shareAppLearnMore')}</dy-link>
          </div>
        </main>
      `;
    }

    const search = typeof location !== 'undefined' ? location.search : '';
    const iframeSrc = `${previewUrl}${search}`;

    return html`
      <div class="stage">
        <header class="topbar">
          <div class="topbar-brand">
            <div class="topbar-icon">
              ${isImageUrl(meta.icon) ? html`<img src=${meta.icon} alt=${meta.name} />` : meta.icon || '📱'}
            </div>
            <div class="topbar-titles">
              <span class="topbar-name">${meta.name}</span>
              <span class="topbar-sub">${i18n.get('shareAppMadeWith')}</span>
            </div>
          </div>
          <button
            type="button"
            class="topbar-cta"
            @click=${this.#handleTopbarAction}
          >
            ${i18n.get('shareAppOpenShort')}
          </button>
        </header>
        <div class="frame-wrap">
          <iframe
            class="preview-frame"
            src=${iframeSrc}
            title=${meta.name}
            allow="clipboard-read; clipboard-write; microphone; camera"
          ></iframe>
        </div>
        <aside class="side-card">
          ${this.#renderCard(id, meta)}
        </aside>
      </div>
      <div
        v-if=${this.#state.showDownload}
        class="modal-backdrop"
        @click=${this.#closeDownload}
      >
        ${this.#renderCard(id, meta, true)}
      </div>
      <div
        v-if=${this.#state.showWechatGuide}
        class="wechat-guide"
        @click=${() => this.#state({ showWechatGuide: false })}
      >
        <svg class="wechat-arrow" viewBox="0 0 80 80" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
          <path d="M16 68 C 22 40, 44 26, 66 12" />
          <path d="M50 11 L 67 11 L 64 28" />
        </svg>
        <p class="wechat-guide-text">${i18n.get('shareAppWechatTip')}</p>
      </div>
    `;
  };
}
