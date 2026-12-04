import type { TemplateResult } from '@mantou/gem';

const style = css`
  :scope {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
  }

  /* Markdown content */
  main {
    flex: 1;
    padding: 48px 0 80px;
  }
  .prose {
    width: min(820px, 100% - 40px);
    margin-inline: auto;
    color: var(--text);
    line-height: 1.75;
    word-wrap: break-word;
  }
  .translate-notice {
    margin: 0 0 24px;
    font-size: 14px;
    color: var(--muted);
  }
  .prose h1 {
    margin: 0 0 20px;
    font-size: clamp(28px, 4vw, 38px);
    line-height: 1.18;
    letter-spacing: -0.025em;
  }
  .prose h2 {
    margin: 40px 0 14px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--line);
    font-size: 22px;
    line-height: 1.3;
    letter-spacing: -0.015em;
  }
  .prose h3 {
    margin: 28px 0 10px;
    font-size: 17px;
    line-height: 1.35;
  }
  .prose h4 {
    margin: 20px 0 8px;
    font-size: 15px;
  }
  .prose p,
  .prose ul,
  .prose ol,
  .prose blockquote,
  .prose pre,
  .prose .table-wrap {
    margin: 0 0 16px;
  }
  .prose ul,
  .prose ol {
    padding-left: 24px;
  }
  .prose li + li {
    margin-top: 6px;
  }
  .prose a {
    color: var(--accent-strong);
    text-underline-offset: 3px;
  }
  .prose hr {
    margin: 32px 0;
    border: 0;
    border-top: 1px solid var(--line);
  }
  .prose blockquote {
    padding: 12px 16px;
    border-left: 3px solid var(--accent);
    border-radius: 0 10px 10px 0;
    background: var(--bg-2);
    color: var(--muted);
  }
  .prose blockquote > :last-child {
    margin-bottom: 0;
  }
  .prose code {
    padding: 2px 6px;
    border-radius: 6px;
    background: var(--bg-2);
    font-family: var(--mono);
    font-size: 0.875em;
  }
  .prose pre {
    overflow-x: auto;
    padding: 16px 18px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--bg-2);
    font-size: 13.5px;
    line-height: 1.6;
  }
  .prose pre code {
    padding: 0;
    border-radius: 0;
    background: transparent;
    font-size: inherit;
  }
  .prose .table-wrap {
    overflow-x: auto;
    border: 1px solid var(--line);
    border-radius: 12px;
  }
  .prose table {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
    line-height: 1.55;
  }
  .prose th,
  .prose td {
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    text-align: left;
    vertical-align: top;
  }
  .prose thead th {
    background: var(--bg-2);
    font-weight: 600;
    white-space: nowrap;
  }
  .prose tbody tr:last-child td {
    border-bottom: 0;
  }

  @media (max-width: 720px) {
    main {
      padding: 32px 0 56px;
    }
  }
`;

@customElement('app-doc-page')
@adoptedStyle(style)
export class AppDocPageElement extends GemElement {
  /** 渲染后的文档 */
  @property content?: TemplateResult;
  @attribute current: string;

  @boolattribute translated: boolean;

  @template()
  #render = () => html`
    <app-site-nav current=${this.current}></app-site-nav>
    <main>
      <article class="prose">
        <p v-if=${this.translated} class="translate-notice">${i18n.get('machineTranslated')}</p>
        ${this.content}
      </article>
    </main>
    <app-site-footer></app-site-footer>
  `;
}
