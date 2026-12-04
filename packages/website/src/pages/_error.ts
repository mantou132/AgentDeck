import type { ErrorData } from '@mantou/gemkit';
import { localizePath } from '$gemkit/i18n';

const style = css`
  :scope {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
  }
  main {
    display: grid;
    flex: 1;
    place-items: center;
    padding: 64px 20px;
  }
  .content {
    max-width: 520px;
    text-align: center;
  }
  .status {
    margin: 0;
    color: var(--accent-strong);
    font-family: var(--mono);
    font-size: clamp(64px, 12vw, 112px);
    font-weight: 700;
    line-height: 1;
    letter-spacing: -0.07em;
  }
  h1 {
    margin: 24px 0 12px;
    font-size: clamp(24px, 4vw, 32px);
    letter-spacing: -0.03em;
  }
  .description {
    margin: 0 0 28px;
    color: var(--muted);
    line-height: 1.6;
  }
  .home {
    display: inline-flex;
    align-items: center;
    min-height: 42px;
    padding: 0 18px;
    border-radius: 999px;
    background: var(--accent);
    color: white;
    font-size: 14px;
    font-weight: 600;
    text-decoration: none;
  }
  .home:hover {
    background: var(--accent-strong);
  }
`;

@page<Record<string, string>, ErrorData>({
  title: ({ data }) => `${data.status === 404 ? i18n.get('notFoundTitle') : i18n.get('errorTitle')} · AgentDeck`,
  meta: { robots: 'noindex' },
})
@adoptedStyle(style)
export default class ErrorPage extends GemElement {
  @property data?: ErrorData;

  @template()
  #render = () => {
    const { data } = this;
    if (!data) return;
    const notFound = data.status === 404;
    return html`
      <app-site-nav current="error"></app-site-nav>
      <main>
        <div class="content">
          <p class="status">${data.status}</p>
          <h1>${i18n.get(notFound ? 'notFoundTitle' : 'errorTitle')}</h1>
          <p class="description">${i18n.get(notFound ? 'notFoundDesc' : 'errorDesc')}</p>
          <a class="home" href=${localizePath(i18n.currentLanguage, '/')}>${i18n.get('backHome')}</a>
        </div>
      </main>
      <app-site-footer></app-site-footer>
    `;
  };
}
