import { agentTool } from '@mantou/gem/lib/agent';
import { PLAYGROUND_RELAY_ID } from 'src/config';
import { getActiveSessionPage, getOpenSessionId, getOpenTaskId, replaceSession, selectSession } from 'src/navigation';
import { getConfigLabel, getConfigSelects } from 'src/session/config-options';
import { hasPendingElicitation } from 'src/session/elicitation';
import { createPendingSession, getAgentStatusText, getSession } from 'src/state/sessions';
import { agentdeckStore, getMessages, getRuntime, isTurnRunning, sessionsStore } from 'src/state/store';

const readOnly = { readOnlyHint: true, untrustedContentHint: true };
const integer = (result: number, min: number, max: number) => {
  if (!Number.isInteger(result) || result < min || result > max) {
    throw new Error(`Expected an integer from ${min} to ${max}.`);
  }
  return result;
};

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const complete = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', complete);
      resolve();
    };
    const timer = setTimeout(complete, ms);
    signal?.addEventListener('abort', complete, { once: true });
    if (signal?.aborted) complete();
  });

/** Mounted only for a connected private relay; removing it unregisters all native tools. */
@customElement('deck-webmcp-tools')
export class AgentDeckWebMcpToolsElement extends GemElement {
  #scope = agentdeckStore.settings;
  #navigating = false;

  #checkScope = (signal?: AbortSignal) => {
    const current = agentdeckStore.settings;
    if (
      signal?.aborted ||
      !this.isConnected ||
      !this.#scope.relayId ||
      this.#scope.relayId === PLAYGROUND_RELAY_ID ||
      current.relayId !== this.#scope.relayId ||
      current.relayUrl !== this.#scope.relayUrl ||
      current.agent !== this.#scope.agent ||
      agentdeckStore.connection !== 'connected'
    ) {
      throw new Error('AgentDeck connection changed or tool cancelled. Check the current session before retrying.');
    }
  };

  async #run<T>(action: () => T, signal?: AbortSignal) {
    try {
      this.#checkScope(signal);
      return await action();
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Tool failed. Check the session before retrying.' };
    }
  }

  #active = (sessionId: string) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('An exact session_id is required.');
    const page = getActiveSessionPage();
    const session = getSession(sessionId);
    if (!page || page.sessionId !== sessionId || !session || session.agent !== this.#scope.agent) {
      throw new Error('Open the intended session first and verify its ID with list_sessions.');
    }
    return { page, session };
  };

  #info = (sessionId: string) => {
    const { page, session } = this.#active(sessionId);
    const runtime = getRuntime(sessionId);
    return {
      session_id: sessionId,
      ready: page.agentReady,
      inputAvailable: page.agentInputAvailable,
      pending: isTurnRunning(sessionId),
      steerable: Boolean(runtime.steeringSupported),
      model: getConfigLabel(getConfigSelects(runtime.options)),
      status: getAgentStatusText(session.agent),
      needsInput: Boolean(
        runtime.permission || runtime.authMethods?.length || hasPendingElicitation(runtime.elicitations),
      ),
    };
  };

  #snapshot = (sessionId: string, count: number) => {
    const info = this.#info(sessionId);
    const messages = getMessages(sessionId)
      .filter((message) => 'role' in message)
      .slice(-count);
    // Bound text size while keeping the latest conversation; never include attachments or raw tool output.
    let remaining = 32000;
    const recent = messages
      .reverse()
      .flatMap(({ id, role, text, streaming }) => {
        if (!remaining) return [];
        const clipped = text.slice(0, remaining);
        remaining -= clipped.length;
        return [{ id, role, text: clipped, streaming: !!streaming, ...(clipped !== text ? { truncated: true } : {}) }];
      })
      .reverse();
    return { ...info, messages: recent, ...(recent.length < messages.length ? { truncated: true } : {}) };
  };

  #waitForPage = async (sessionId: string) => {
    for (let i = 0; i < 80; i++) {
      this.#checkScope();
      if (getActiveSessionPage()?.sessionId === sessionId) {
        const info = this.#info(sessionId);
        if (info.ready)
          return {
            session_id: sessionId,
            pending: info.pending,
            model: info.model,
            inputAvailable: info.inputAvailable,
          };
      }
      await wait(125);
    }
    throw new Error('Could not verify the active session. Check list_sessions before retrying.');
  };

  #requireIdle = (sessionId: string) => {
    const { page, session } = this.#active(sessionId);
    if (!page.agentInputAvailable || isTurnRunning(sessionId)) {
      throw new Error('Finish the current turn or clear the draft before switching sessions.');
    }
    return session;
  };

  #navigate = async (action: () => string) => {
    if (this.#navigating) throw new Error('Another session is opening. Check list_sessions.');
    this.#navigating = true;
    try {
      return await this.#waitForPage(action());
    } finally {
      this.#navigating = false;
    }
  };

  #loadedSessions = () =>
    sessionsStore.sessionGroups
      .flatMap(({ sessions }) => sessions)
      .filter((session) => session.agent === this.#scope.agent && !getRuntime(session.sessionId).deleting);

  /**
   * Find sessions on the current private AgentDeck host and selected agent.
   * @param query Title or working directory substring
   * @param limit Maximum results (1–100)
   */
  @agentTool({ name: 'list_sessions', annotations: readOnly })
  listSessions(query: string = '', limit: number = 20) {
    return this.#run(() => {
      if (typeof query !== 'string') throw new Error('query must be a string.');
      const count = integer(limit, 1, 100);
      const current = getActiveSessionPage()?.sessionId;
      const sessions = this.#loadedSessions()
        .filter((session) => `${session.title ?? ''} ${session.cwd}`.toLowerCase().includes(query.toLowerCase()))
        .sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0));
      return {
        active: current && getSession(current)?.agent === this.#scope.agent ? current : null,
        sessions: sessions.slice(0, count).map(({ sessionId, title, cwd, updatedAt }) => ({
          id: sessionId,
          title,
          cwd,
          updated: updatedAt,
          pending: isTurnRunning(sessionId),
        })),
      };
    });
  }

  /**
   * Read recent user and agent messages of the exact visible session, excluding raw tool output and attachments.
   * @param session_id Active ID from list_sessions
   * @param limit Number of recent messages (1–50)
   */
  @agentTool({ name: 'read_session', annotations: readOnly })
  readSession(session_id: string, limit: number = 5) {
    return this.#run(() => this.#snapshot(session_id, integer(limit, 1, 50)));
  }

  /**
   * Wait until the visible turn stops, needs human input, disconnects or times out. Never cancels or approves a turn.
   * @param session_id Active ID from list_sessions
   * @param wait_seconds Timeout in seconds (0–900)
   */
  // The pinned SWC plugin predates signal-aware schema generation. Remove the
  // explicit schema/parameters after published Gem and unplugin-gem are upgraded.
  @agentTool({
    name: 'wait_for_session',
    annotations: readOnly,
    signal: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Active ID from list_sessions' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 900, default: 10, description: 'Timeout in seconds' },
      },
      required: ['session_id'],
    },
    parameters: ['session_id', 'wait_seconds'],
  })
  waitForSession(session_id: string, wait_seconds: number = 10, signal: AbortSignal) {
    return this.#run(async () => {
      const end = Date.now() + integer(wait_seconds, 0, 900) * 1000;
      while (true) {
        this.#checkScope(signal);
        const info = this.#snapshot(session_id, 1);
        if (!info.pending || info.needsInput || !info.ready) return { ...info, timedOut: false };
        if (Date.now() >= end) return { ...info, timedOut: true };
        await wait(Math.min(750, end - Date.now()), signal);
      }
    }, signal);
  }

  /**
   * Open an existing session from list_sessions, which may mark it read. Does not submit a prompt.
   * @param session_id Exact session ID to open
   */
  @agentTool({ name: 'open_session' })
  openSession(session_id: string) {
    return this.#run(() => {
      if (!this.#loadedSessions().some((session) => session.sessionId === session_id))
        throw new Error('Choose a session from list_sessions.');
      return this.#navigate(() => {
        const current = getOpenSessionId();
        if (current === session_id && !getActiveSessionPage())
          throw new Error('Close the page covering this session first.');
        if (current !== session_id) {
          if (current) this.#requireIdle(current);
          if (getOpenTaskId()) throw new Error('Close the task page first.');
          selectSession(session_id);
        }
        return session_id;
      });
    });
  }

  /**
   * Open a blank session in the same agent and directory as the visible existing session. Does not send a prompt.
   * @param session_id Active source session ID
   */
  @agentTool({ name: 'create_session' })
  createSession(session_id: string) {
    return this.#run(() =>
      this.#navigate(() => {
        const source = this.#requireIdle(session_id);
        if (source.pendingCreation || !source.cwd) throw new Error('Choose an idle existing session.');
        const pending = createPendingSession({ agent: source.agent, cwd: source.cwd });
        replaceSession(pending.sessionId);
        return pending.sessionId;
      }),
    );
  }

  /**
   * Submit a user-authorized prompt to the exact visible private coding session. Can start real work. Never retry blindly or approve permissions on the user's behalf.
   * @param session_id Active ID from list_sessions
   * @param prompt User-authorized task or follow-up for this coding agent
   * @param steer Require an already running, steerable turn
   */
  @agentTool({ name: 'send_prompt', annotations: { consequentialHint: true } })
  sendPrompt(session_id: string, prompt: string, steer: boolean = false) {
    return this.#run(async () => {
      const { page } = this.#active(session_id);
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000 || typeof steer !== 'boolean') {
        throw new Error('Provide a nonempty prompt up to 32000 characters and a boolean steer.');
      }
      if (this.#navigating || !(await page.submitAgentPrompt(prompt, steer))) {
        throw new Error('Prompt not accepted. Inspect read_session and the draft before retrying.');
      }
      this.#checkScope();
      return { accepted: true, session_id: page.sessionId, steer };
    });
  }
}
