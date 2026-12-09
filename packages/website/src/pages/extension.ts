import {
  CHROME_EXTENSION_URL,
  EDGE_EXTENSION_URL,
  extensionStoreUrl,
  FIREFOX_EXTENSION_URL,
} from '../lib/extension-store';

const STORES = [
  { label: 'extensionChrome', url: CHROME_EXTENSION_URL },
  { label: 'extensionEdge', url: EDGE_EXTENSION_URL },
  { label: 'extensionFirefox', url: FIREFOX_EXTENSION_URL },
] as const;

const style = css`
  :scope {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
  }
  main {
    flex: 1;
    display: grid;
    align-content: center;
    gap: 12px;
    padding: 64px 20px;
    text-align: center;
  }
  h1 {
    margin: 0;
    font-size: clamp(26px, 5vw, 38px);
    letter-spacing: -0.03em;
  }
  p {
    margin: 0 0 18px;
    color: var(--muted);
  }
  .stores {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 12px;
  }
  a {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    padding: 0 18px;
    border: 1px solid var(--line);
    border-radius: 12px;
    color: var(--text);
    font-weight: 600;
    text-decoration: none;
  }
  a:hover {
    border-color: var(--accent);
    color: var(--accent-strong);
  }
`;

@page({
  title: () => `${i18n.get('extensionTitle')} · AgentDeck`,
  meta: () => ({ description: i18n.get('extensionDesc'), robots: 'noindex' }),
})
@adoptedStyle(style)
export default class ExtensionPage extends GemElement {
  @effect(() => [])
  #redirect = () => {
    const url = extensionStoreUrl(navigator.userAgent);
    if (url) location.replace(url);
  };

  @template()
  #render = () => html`
    <app-site-nav></app-site-nav>
    <main>
      <h1>${i18n.get('extensionTitle')}</h1>
      <p>${i18n.get('extensionDesc')}</p>
      <div class="stores">
        ${STORES.map(({ label, url }) => html`<a href=${url}><span>${i18n.get(label)}</span></a>`)}
      </div>
    </main>
    <app-site-footer></app-site-footer>
  `;
}
