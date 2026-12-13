import { i18n } from 'src/i18n';
import { startToolAuth, type ToolAuthRequest } from 'src/state/auth';
import { icons } from 'src/styles/icons';
import { agentDeckTheme } from 'src/styles/theme';

const parseAuth = (source: string): ToolAuthRequest | undefined => {
  try {
    const { title, command, cwd, resume } = JSON.parse(source);
    if (typeof title !== 'string' || !title.trim()) return;
    if (!Array.isArray(command) || !command.length) return;
    if (!command.every((arg): arg is string => typeof arg === 'string') || !command[0].trim()) return;
    const request: ToolAuthRequest = { title: title.trim(), command };
    if (typeof cwd === 'string' && cwd.trim()) request.cwd = cwd.trim();
    if (typeof resume === 'string' && resume.trim()) request.resume = resume.trim();
    return request;
  } catch {}
};

const formatCommand = (argv: string[]) =>
  argv.map((arg) => (/^[A-Za-z0-9\-_./:=@+]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`)).join(' ');

const style = css`
  :host {
    display: block;
    box-sizing: border-box;
    overflow: hidden;
  }
  .card {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    width: 100%;
    padding: 0.75rem;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .card:active {
    background: color-mix(in srgb, currentColor 5%, transparent);
  }
  tap-use {
    flex-shrink: 0;
    width: 1.5rem;
    color: ${agentDeckTheme.primaryColor};
  }
  .text {
    flex: 1;
    min-width: 0;
  }
  .title {
    color: ${agentDeckTheme.highlightColor};
    font-weight: 600;
  }
  .command {
    margin-top: 0.25rem;
    color: ${agentDeckTheme.describeColor};
    font-family: ${agentDeckTheme.codeFont};
    font-size: ${agentDeckTheme.fontSizeXs};
    line-height: 1.4;
    word-break: break-all;
  }
  .action {
    flex-shrink: 0;
    align-self: center;
    color: ${agentDeckTheme.primaryStrongColor};
    font-size: ${agentDeckTheme.fontSizeXs};
    font-weight: 600;
  }
  pre {
    margin: 0;
    padding: 0.75rem;
    overflow: auto;
    font-family: ${agentDeckTheme.codeFont};
    font-size: ${agentDeckTheme.fontSizeXs};
  }
`;

/** A remote CLI authorization card; tapping it runs the command on the host via `remote_auth`. */
@customElement('deck-auth')
@adoptedStyle(style)
@shadow()
export class DeckAuthElement extends GemElement {
  @attribute source: string;

  @memo((i) => [i.source])
  get #request() {
    return parseAuth(this.source);
  }

  @template()
  #render = () => {
    const request = this.#request;
    if (!request) return html`<pre>${this.source}</pre>`;
    return html`
      <button class="card" type="button" @click=${() => startToolAuth(request)}>
        <tap-use .element=${icons.terminal}></tap-use>
        <div class="text">
          <div class="title">${request.title}</div>
          <div class="command">${formatCommand(request.command)}</div>
        </div>
        <span class="action">${i18n.get('login.action')}</span>
      </button>
    `;
  };
}
