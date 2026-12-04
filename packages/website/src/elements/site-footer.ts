import { localizePath } from '$gemkit/i18n';

const GITHUB = 'https://github.com/mantou132/AgentDeck';

const style = css`
  :scope {
    display: block;
    padding: 32px 0;
    border-top: 1px solid var(--line);
    color: var(--muted);
    font-size: 14px;
  }
  .wrap {
    width: min(1120px, 100% - 40px);
    margin-inline: auto;
    display: flex;
    flex-wrap: wrap;
    gap: 12px 24px;
    justify-content: space-between;
  }
  .links {
    display: flex;
    flex-wrap: wrap;
    gap: 20px;
  }
  .links a {
    text-decoration: none;
  }
  .links a:hover {
    color: var(--text);
  }
`;

@customElement('app-site-footer')
@adoptedStyle(style)
export class AppSiteFooterElement extends GemElement {
  @template()
  #render = () => {
    const lang = i18n.currentLanguage;
    return html`
      <footer class="wrap">
        <span>© AgentDeck</span>
        <div class="links">
          <a href=${GITHUB}>GitHub</a>
          <a href="${GITHUB}/issues">${i18n.get('support')}</a>
          <a href=${localizePath(lang, '/cloud-setup')}>${i18n.get('cloudSetup')}</a>
          <a href=${localizePath(lang, '/agent-login')}>${i18n.get('agentLogin')}</a>
          <a href=${localizePath(lang, '/skills')}>${i18n.get('skills')}</a>
          <a href=${localizePath(lang, '/comparison')}>${i18n.get('comparison')}</a>
          <a href=${localizePath(lang, '/privacy')}>${i18n.get('privacy')}</a>
        </div>
      </footer>
    `;
  };
}
