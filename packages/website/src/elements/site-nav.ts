import { languages, localizePath } from '$gemkit/i18n';
import { docLinks, GITHUB } from '../lib/site-links';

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
    const path = routeStore.path;
    const isHome = !this.error && path === '/';
    return html`
      <nav class="wrap">
        <gem-link class="brand" path="/"><img src="/icon.png" alt="" />AgentDeck</gem-link>
        <div class="links">
          ${
            isHome
              ? html`
                  <a href="#features">${i18n.get('navFeatures')}</a>
                  <a href="#start">${i18n.get('navStart')}</a>
                  <a href="#security">${i18n.get('navSecurity')}</a>
                `
              : docLinks.map(
                  ([target, label]) => html`
                    <gem-active-link path=${target} pattern=${target} aria-current=${path === target ? 'page' : null}>
                      ${i18n.get(label)}
                    </gem-active-link>
                  `,
                )
          }
          <a class="keep" href=${GITHUB}>GitHub</a>
          ${languages
            .filter((item) => item !== lang)
            .map(
              (item) =>
                html`<a class="keep" href=${localizePath(item, this.error ? '/' : path)}>${LANGUAGE_NAMES[item]}</a>`,
            )}
        </div>
      </nav>
    `;
  };
}
