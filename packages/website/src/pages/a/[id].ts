import type { SharedAppPageData } from './[id].server';

const style = css`
  :scope {
    display: flex;
    flex-direction: column;
    min-height: 100dvh;
    background: var(--bg);
    color: var(--text);
  }
  main {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 32px 20px 48px;
  }
  .card {
    width: 100%;
    max-width: 440px;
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
    margin: 0 0 24px;
    color: var(--muted);
    font-size: 15px;
    line-height: 1.5;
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
  .divider {
    margin: 24px 0 16px;
    font-size: 13px;
    color: var(--muted);
  }
  .stores {
    display: flex;
    justify-content: center;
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

  @template()
  #render = () => {
    const meta = this.data?.meta;
    const id = this.data?.id || '';

    if (!meta) {
      return html`
        <main>
          <div class="card">
            <div class="icon">📦</div>
            <h1>${i18n.get('shareAppNotFoundTitle')}</h1>
            <p class="desc">${i18n.get('shareAppNotFoundDesc')}</p>
            <a class="home-link" href="/">${i18n.get('shareAppLearnMore')}</a>
          </div>
        </main>
      `;
    }

    return html`
      <main>
        <div class="card">
          <div class="icon">
            ${isImageUrl(meta.icon) ? html`<img src=${meta.icon} alt=${meta.name} />` : meta.icon || '📱'}
          </div>
          <h1>${meta.name}</h1>
          <p class="desc" v-if=${Boolean(meta.description)}>${meta.description}</p>
          <a class="open-btn" href=${`agentdeck://a/${encodeURIComponent(id)}`}>
            ${i18n.get('shareAppOpen')}
          </a>
          <div class="divider">${i18n.get('shareAppNoApp')}</div>
          <div class="stores">
            <app-stores></app-stores>
          </div>
          <ul class="perks">
            <li>${i18n.get('shareAppPerkOffline')}</li>
            <li>${i18n.get('shareAppPerkNative')}</li>
            <li>${i18n.get('shareAppPerkNoPair')}</li>
          </ul>
        </div>
      </main>
    `;
  };
}
