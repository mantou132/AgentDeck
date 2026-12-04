import { languages, localizePath } from '$gemkit/i18n';

const GITHUB = 'https://github.com/mantou132/AgentDeck';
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
  .links a {
    color: var(--muted);
    text-decoration: none;
  }
  .links a:hover,
  .links a[aria-current='page'] {
    color: var(--text);
  }
  .links a[aria-current='page'] {
    font-weight: 600;
  }
  @media (max-width: 860px) {
    .links a:not(.keep) {
      display: none;
    }
  }
`;

@customElement('app-site-nav')
@adoptedStyle(style)
export class AppSiteNavElement extends GemElement {
  /** Empty on the home page; set on doc and error pages. */
  @attribute current: string;

  @template()
  #render = () => {
    const lang = i18n.currentLanguage;
    return html`
      <nav class="wrap">
        <a class="brand" href=${localizePath(lang, '/')}><img src="/icon.png" alt="" />AgentDeck</a>
        <div class="links">
          ${
            this.current
              ? html`
                  <a
                    href=${localizePath(lang, '/cloud-setup')}
                    aria-current=${this.current === 'cloud-setup' ? 'page' : 'false'}
                  >
                    ${i18n.get('cloudSetup')}
                  </a>
                  <a
                    href=${localizePath(lang, '/agent-login')}
                    aria-current=${this.current === 'agent-login' ? 'page' : 'false'}
                  >
                    ${i18n.get('agentLogin')}
                  </a>
                  <a
                    href=${localizePath(lang, '/skills')}
                    aria-current=${this.current === 'skills' ? 'page' : 'false'}
                  >
                    ${i18n.get('skills')}
                  </a>
                  <a
                    href=${localizePath(lang, '/comparison')}
                    aria-current=${this.current === 'comparison' ? 'page' : 'false'}
                  >
                    ${i18n.get('comparison')}
                  </a>
                  <a
                    href=${localizePath(lang, '/privacy')}
                    aria-current=${this.current === 'privacy' ? 'page' : 'false'}
                  >
                    ${i18n.get('privacy')}
                  </a>
                `
              : html`
                  <a href="#features">${i18n.get('navFeatures')}</a>
                  <a href="#start">${i18n.get('navStart')}</a>
                  <a href="#security">${i18n.get('navSecurity')}</a>
                `
          }
          <a class="keep" href=${GITHUB}>GitHub</a>
          ${languages
            .filter((item) => item !== lang)
            .map(
              (item) =>
                html`<a class="keep" href=${localizePath(item, this.current === 'error' ? '/' : undefined)}>${LANGUAGE_NAMES[item]}</a>`,
            )}
        </div>
      </nav>
    `;
  };
}
