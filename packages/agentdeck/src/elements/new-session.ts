import type { Emitter } from '@mantou/gem/lib/decorators';
import { i18n } from 'src/i18n';
import { openSession } from 'src/navigation';
import { getSession } from 'src/state/sessions';
import { getRuntime, sessionsStore } from 'src/state/store';
import { icons } from 'src/styles/icons';
import { agentDeckTheme } from 'src/styles/theme';

type ProposalStatus = 'start' | 'running' | 'waiting' | 'error' | 'done';

/** `cwd` is the directory the agent asked for; without it the session page picks one. */
export type NewSessionProposal = { title: string; prompt: string; cwd?: string };

/** Body of an `agentdeck-session` fenced block, as taught by the host's session skill. */
const parseProposal = (source: string): NewSessionProposal | undefined => {
  try {
    const { title, prompt, cwd } = JSON.parse(source);
    if (typeof prompt === 'string' && prompt.trim())
      return {
        title: typeof title === 'string' ? title : '',
        prompt,
        cwd: typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined,
      };
  } catch {}
};

/** Prompts already started and the session id they opened, so tapping again navigates back to it. */
const startedStore = createStore({ sessions: new Map<string, string>() });

export const markSessionProposalStarted = (prompt: string, sessionId: string) => {
  startedStore({ sessions: new Map(startedStore.sessions).set(prompt, sessionId) });
};

/** Updates the mapped id when a pending session is promoted to its remote id. */
export const updateSessionProposalId = (oldSessionId: string, newSessionId: string) => {
  let changed = false;
  const next = new Map(startedStore.sessions);
  for (const [prompt, id] of next) {
    if (id === oldSessionId) {
      next.set(prompt, newSessionId);
      changed = true;
    }
  }
  if (changed) startedStore({ sessions: next });
};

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
  .card:disabled {
    cursor: default;
  }
  .card:disabled .pill {
    color: ${agentDeckTheme.describeColor};
    background: color-mix(in srgb, currentColor 10%, transparent);
  }
  .card:not(:disabled):active {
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
  .cwd {
    overflow: hidden;
    color: ${agentDeckTheme.describeColor};
    font-family: ${agentDeckTheme.codeFont};
    font-size: ${agentDeckTheme.fontSizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .prompt {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    overflow: hidden;
    color: ${agentDeckTheme.describeColor};
    font-size: ${agentDeckTheme.fontSizeXs};
    line-height: 1.5;
    white-space: pre-wrap;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    flex-shrink: 0;
    align-self: center;
    padding: 0.2rem 0.6rem;
    border-radius: 9999px;
    font-size: ${agentDeckTheme.fontSizeXs};
    font-weight: 600;
    line-height: 1.4;
    white-space: nowrap;
  }
  .pill.start,
  .pill.running {
    color: ${agentDeckTheme.primaryStrongColor};
    background: ${agentDeckTheme.primarySoftColor};
  }
  .pill.waiting {
    color: ${agentDeckTheme.noticeColor};
    background: color-mix(in srgb, ${agentDeckTheme.noticeColor} 12%, transparent);
  }
  .pill.error {
    color: ${agentDeckTheme.negativeColor};
    background: color-mix(in srgb, ${agentDeckTheme.negativeColor} 12%, transparent);
  }
  .pill.done {
    color: ${agentDeckTheme.positiveColor};
    background: color-mix(in srgb, ${agentDeckTheme.positiveColor} 12%, transparent);
  }
  .dot {
    width: 0.375rem;
    height: 0.375rem;
    border-radius: 9999px;
    background: currentColor;
    animation: pulse 1.4s ease-in-out infinite;
  }
  @keyframes pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.35;
    }
  }
  pre {
    margin: 0;
    padding: 0.75rem;
    overflow: auto;
    font-family: ${agentDeckTheme.codeFont};
    font-size: ${agentDeckTheme.fontSizeXs};
  }
`;

const getProposalStatus = (sessionId?: string): ProposalStatus => {
  if (!sessionId || !getSession(sessionId)) return 'start';
  const runtime = getRuntime(sessionId);
  if (runtime.permission) return 'waiting';
  if (runtime.running || runtime.creating) return 'running';
  if (runtime.error) return 'error';
  return 'done';
};

/** A follow-up task the agent proposes; tapping it starts a new session with its prompt. */
@customElement('deck-new-session')
@adoptedStyle(style)
@connectStore(startedStore)
@connectStore(sessionsStore)
@shadow()
export class DeckNewSessionElement extends GemElement {
  @attribute source: string;
  /** Proposal for the session page to start a new session with. */
  @globalemitter newSession: Emitter<NewSessionProposal>;

  @memo((i) => [i.source])
  get #proposal() {
    return parseProposal(this.source);
  }

  @template()
  #render = () => {
    const proposal = this.#proposal;
    // Invalid JSON stays readable as the original block.
    if (!proposal) return html`<pre>${this.source}</pre>`;
    const { title, prompt, cwd } = proposal;
    const startedSessionId = startedStore.sessions.get(prompt);
    const status = getProposalStatus(startedSessionId);
    const active = status !== 'start';
    const onClick = () => {
      if (startedSessionId && active) {
        openSession(startedSessionId);
      } else {
        this.newSession(proposal);
      }
    };
    return html`
      <button class="card" type="button" @click=${onClick}>
        <tap-use .element=${active ? icons.right : icons.add}></tap-use>
        <div class="text">
          <div class="title">${title || i18n.get('session.newSession')}</div>
          <div class="cwd" v-if=${!!cwd}>${cwd}</div>
          <div class="prompt">${prompt}</div>
        </div>
        <span class="pill ${status}">
          <span class="dot" v-if=${status === 'running'}></span>
          ${i18n.get(`newSession.${status}`)}
        </span>
      </button>
    `;
  };
}
