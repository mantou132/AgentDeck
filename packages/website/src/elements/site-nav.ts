import { languages, localizePath } from '$gemkit/i18n';
import { GITHUB, getDocLinks, homePath } from '../lib/site-links';

const LANGUAGE_NAMES: Record<string, string> = { en: 'English', zh: '中文' };

const style = css`
  :scope {
    display: block;
    position: sticky;
    top: 0;
    z-index: 10;
    backdrop-filter: blur(14px);
    background: rgb(255 255 255 / 0.8);
    border-bottom: 1px solid var(--line);
  }
  .wrap {
    width: min(1120px, 100% - 40px);
    margin-inline: auto;
    display: flex;
    align-items: center;
    gap: 24px;
    height: 60px;
  }
  .brand {
    display: flex;
    color: inherit;
    align-items: center;
    gap: 10px;
    font-weight: 700;
    text-decoration: none;
  }
  .brand img {
    width: 30px;
    height: 30px;
    border-radius: 8px;
  }
  .links {
    display: flex;
    gap: 22px;
    margin-left: auto;
    font-size: 14px;
  }
  .links > * {
    color: var(--muted);
    text-decoration: none;
  }
  .links > :hover,
  .links > :state(active) {
    color: var(--text);
  }
  .links > :state(active) {
    font-weight: 600;
  }
  @media (max-width: 860px) {
    .links > :not(.keep) {
      display: none;
    }
  }
`;

@customElement('app-site-nav')
@connectStore(routeStore)
@adoptedStyle(style)
export class AppSiteNavElement extends GemElement {
  @boolattribute error: boolean;

  @template()
  #render = () => {
    const lang = i18n.currentLanguage;
    const currentPath = routeStore.path;
    const isHome = !this.error && currentPath === homePath;
    return html`
      <nav class="wrap">
        <dy-link class="brand" path=${homePath}><img src="/icon.png" alt="" />AgentDeck</dy-link>
        <div class="links">
          ${
            isHome
              ? html`
                  <a href="#features">${i18n.get('navFeatures')}</a>
                  <a href="#start">${i18n.get('navStart')}</a>
                  <a href="#security">${i18n.get('navSecurity')}</a>
                `
              : getDocLinks().map(
                  ({ path, label }) => html`<dy-active-link path=${path} pattern=${path}>${label}</dy-active-link>`,
                )
          }
          <a class="keep" href=${GITHUB}>GitHub</a>
          ${languages
            .filter((item) => item !== lang)
            .map(
              (item) =>
                html`<a class="keep" href=${localizePath(item, this.error ? homePath : currentPath)}>${LANGUAGE_NAMES[item]}</a>`,
            )}
        </div>
      </nav>
    `;
  };
}
