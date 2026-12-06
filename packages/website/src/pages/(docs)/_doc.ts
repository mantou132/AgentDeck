import { htmlTemplate } from '../../lib/html';
import type { Doc } from '../../lib/markdown.server';

export const docStyle = css`
  :scope {
    display: block;
  }
  .translate-notice {
    margin: 0 0 24px;
    font-size: 14px;
    color: var(--muted);
  }
  h1 {
    margin: 0 0 20px;
    font-size: clamp(28px, 4vw, 38px);
    line-height: 1.18;
    letter-spacing: -0.025em;
  }
  h2 {
    margin: 40px 0 14px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--line);
    font-size: 22px;
    line-height: 1.3;
    letter-spacing: -0.015em;
  }
  h3 {
    margin: 28px 0 10px;
    font-size: 17px;
    line-height: 1.35;
  }
  h4 {
    margin: 20px 0 8px;
    font-size: 15px;
  }
  p,
  ul,
  ol,
  blockquote,
  pre,
  .table-wrap {
    margin: 0 0 16px;
  }
  ul,
  ol {
    padding-left: 24px;
  }
  li + li {
    margin-top: 6px;
  }
  a {
    color: var(--accent-strong);
    text-underline-offset: 3px;
  }
  hr {
    margin: 32px 0;
    border: 0;
    border-top: 1px solid var(--line);
  }
  blockquote {
    padding: 12px 16px;
    border-left: 3px solid var(--accent);
    border-radius: 0 10px 10px 0;
    background: var(--bg-2);
    color: var(--muted);
  }
  blockquote > :last-child {
    margin-bottom: 0;
  }
  code {
    padding: 2px 6px;
    border-radius: 6px;
    background: var(--bg-2);
    font-family: var(--mono);
    font-size: 0.875em;
  }
  pre {
    overflow-x: auto;
    padding: 16px 18px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--bg-2);
    font-size: 13.5px;
    line-height: 1.6;
  }
  pre code {
    padding: 0;
    border-radius: 0;
    background: transparent;
    font-size: inherit;
  }
  .table-wrap {
    overflow-x: auto;
    border: 1px solid var(--line);
    border-radius: 12px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
    line-height: 1.55;
  }
  th,
  td {
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    text-align: left;
    vertical-align: top;
  }
  thead th {
    background: var(--bg-2);
    font-weight: 600;
    white-space: nowrap;
  }
  tbody tr:last-child td {
    border-bottom: 0;
  }
`;

export function renderDocContent(data?: Doc) {
  if (!data) return;
  return html`
    <p v-if=${data.translated} class="translate-notice">${i18n.get('machineTranslated')}</p>
    ${htmlTemplate(data.html)}
  `;
}
