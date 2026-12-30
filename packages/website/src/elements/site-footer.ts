import { docLinks, GITHUB } from '../lib/site-links';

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
  .links > * {
    color: inherit;
    text-decoration: none;
  }
  .links > :hover {
    color: var(--text);
  }
`;

@customElement('app-site-footer')
@adoptedStyle(style)
export class AppSiteFooterElement extends GemElement {
  @template()
  #render = () => html`
    <footer class="wrap">
      <span>© AgentDeck</span>
      <div class="links">
        <a href=${GITHUB}>GitHub</a>
        <a href="${GITHUB}/issues">${i18n.get('support')}</a>
        ${docLinks.map(([path, label]) => html`<gem-link path=${path}>${i18n.get(label)}</gem-link>`)}
      </div>
    </footer>
  `;
}
