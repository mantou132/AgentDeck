/**
 * Scriptable in-memory mock Relay WebSocket for recording interactive
 * AgentDeck flows (streaming turns, mid-turn steering, permission approval,
 * host switching, Git diffs, and scheduled tasks).
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function attachInteractiveMockRelay(page, mock) {
  let msgSeq = 0;
  const epoch = 'ep-video-1';
  const sessionSeq = new Map();
  let currentHost = mock.hosts[0];

  for (const [sid, entry] of Object.entries(mock.sessionEvents)) {
    sessionSeq.set(sid, entry.events.length);
  }

  return page.routeWebSocket(/ws:\/\/127\.0\.0\.1\/mock-relay/, (ws) => {
    const deliver = (payload) => {
      msgSeq += 1;
      try {
        ws.send(
          JSON.stringify({
            type: 'message',
            message_id: `mock-v-${msgSeq}`,
            sequence: msgSeq,
            payload,
          }),
        );
      } catch {
        // Ignore frames sent after the page closes
      }
    };

    const reply = (id, result) => deliver({ id, result, peerId: 1 });
    const notify = (method, params) => deliver({ method, params, peerId: 1 });

    const pushSessionEvent = (agent, sessionId, eventObj) => {
      const next = (sessionSeq.get(sessionId) ?? 0) + 1;
      sessionSeq.set(sessionId, next);
      const event = { seq: next, ...eventObj };
      const entry = mock.sessionEvents[sessionId];
      if (entry) entry.events.push(event);
      notify('agent_session_event', { agent, sessionId, epoch, event });
    };

    const activeTurns = new Map();

    const runDispatchTurn = async (agent, sessionId) => {
      const state = { steered: false, resolveSteer: null };
      activeTurns.set(sessionId, state);
      const entry = mock.sessionEvents[sessionId];
      if (entry) entry.running = true;

      notify('agent_session_state', { agent, sessionId, running: true });
      pushSessionEvent(agent, sessionId, { event: 'turn_started' });

      await sleep(320);
      pushSessionEvent(agent, sessionId, {
        event: 'session_update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-live-1',
          title: mock.lang === 'zh-CN' ? '编辑 src/auth/refresh.ts' : 'Edit src/auth/refresh.ts',
          kind: 'edit',
          status: 'in_progress',
        },
      });

      for (const chunk of mock.scripts.dispatchChunksBeforeSteer) {
        await sleep(380);
        pushSessionEvent(agent, sessionId, {
          event: 'session_update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: chunk },
          },
        });
      }

      // Wait briefly for the scripted mid-turn steering prompt to arrive
      if (!state.steered) {
        await new Promise((resolve) => {
          state.resolveSteer = resolve;
          setTimeout(resolve, 4500);
        });
      }

      await sleep(350);
      pushSessionEvent(agent, sessionId, {
        event: 'session_update',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-live-1',
          status: 'completed',
        },
      });
      pushSessionEvent(agent, sessionId, {
        event: 'session_update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-live-2',
          title: 'pnpm test test/auth-refresh.test.mjs',
          kind: 'execute',
          status: 'completed',
        },
      });

      for (const chunk of mock.scripts.dispatchChunksAfterSteer) {
        await sleep(360);
        pushSessionEvent(agent, sessionId, {
          event: 'session_update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: chunk },
          },
        });
      }

      await sleep(220);
      if (entry) entry.running = false;
      activeTurns.delete(sessionId);
      pushSessionEvent(agent, sessionId, { event: 'turn_ended', stopReason: 'end_turn' });
      notify('agent_session_state', { agent, sessionId, running: false });
    };

    const finishApprovedTurn = async (agent, sessionId, requestId) => {
      const entry = mock.sessionEvents[sessionId];
      if (entry) entry.userInputs = [];
      mock.pendingUserInputs = [];
      mock.activeSessions = [];

      notify('agent_user_input_resolved', { agent, sessionId, requestId });
      await sleep(420);
      pushSessionEvent(agent, sessionId, {
        event: 'session_update',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-a2',
          status: 'completed',
        },
      });

      for (const chunk of mock.scripts.approveFinishChunks) {
        await sleep(320);
        pushSessionEvent(agent, sessionId, {
          event: 'session_update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: chunk },
          },
        });
      }

      await sleep(200);
      if (entry) entry.running = false;
      pushSessionEvent(agent, sessionId, { event: 'turn_ended', stopReason: 'end_turn' });
      notify('agent_session_state', { agent, sessionId, running: false });
    };

    // Match host from URL query if present (`?relayId=...`), otherwise default to first host
    setTimeout(() => {
      ws.send(JSON.stringify({ type: 'ready', endpoint: '2', peers: ['host'] }));
    }, 10);

    ws.onMessage((raw) => {
      let frame;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (frame.type !== 'message') return;
      if (frame.message_id) {
        ws.send(JSON.stringify({ type: 'ack', message_id: frame.message_id }));
      }
      const rpc = frame.payload;
      if (!rpc?.method) return;
      const { id, method, params = {} } = rpc;

      switch (method) {
        case 'peer_attach': {
          // Track active host from the page's current settings if switched
          reply(id, {
            peerId: 1,
            version: '1.1.0',
            hostname: currentHost.hostname,
            home: currentHost.home,
            customAgents: [],
            skillsMissing: false,
            restrictedFeatures: [],
          });
          break;
        }
        case 'agent_active_sessions':
          reply(id, {
            sessions: mock.activeSessions,
            userInputs: mock.pendingUserInputs,
          });
          break;
        case 'agent_session_list':
          reply(id, { sessions: mock.sessions });
          break;
        case 'task_list':
          reply(id, { tasks: mock.tasks });
          break;
        case 'task_runs':
          reply(id, { runs: mock.taskRuns[params.id] || [] });
          break;
        case 'agent_session_open': {
          const entry = mock.sessionEvents[params.sessionId] || {
            running: false,
            steeringSupported: true,
            userInputs: [],
            suggestion: null,
            events: [],
          };
          const meta = mock.sessions.find((s) => s.sessionId === params.sessionId);
          if (entry.events.length) {
            deliver({ id, event: { events: entry.events }, peerId: 1 });
          }
          reply(id, {
            agent: params.agent || 'claude-acp',
            sessionId: params.sessionId,
            epoch,
            seq: sessionSeq.get(params.sessionId) ?? entry.events.length,
            title: meta?.title,
            updatedAt: meta?.updatedAt,
            modes: null,
            configOptions: mock.configOptions,
            steeringSupported: entry.steeringSupported ?? true,
            running: entry.running,
            userInputs: entry.userInputs,
            suggestion: entry.suggestion,
            fullReplay: true,
            freshLoad: false,
          });
          break;
        }
        case 'agent_prompt': {
          const agent = params.agent || 'claude-acp';
          const sessionId = params.sessionId;
          reply(id, { ok: true, agent, sessionId });
          const runningTurn = activeTurns.get(sessionId);
          if (runningTurn) {
            // Mid-turn steering message
            runningTurn.steered = true;
            pushSessionEvent(agent, sessionId, {
              event: 'session_update',
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: params.prompt || '' },
                _meta: params.clientMessageId ? { clientMessageId: params.clientMessageId } : undefined,
              },
            });
            runningTurn.resolveSteer?.();
          } else {
            runDispatchTurn(agent, sessionId);
          }
          break;
        }
        case 'agent_user_input_respond': {
          reply(id, { ok: true });
          finishApprovedTurn(params.agent || 'claude-acp', params.sessionId, params.requestId);
          break;
        }
        case 'agent_session_unsubscribe':
        case 'agent_session_set_unread':
          reply(id, { ok: true });
          break;
        case 'git_status':
          reply(id, mock.gitStatus);
          break;
        case 'git_diff':
          reply(id, mock.gitDiff);
          break;
        default:
          reply(id, {});
      }
    });

    // Helper exposed via mock object so host-switch clip can update peer_attach hostname
    mock.setCurrentHost = (relayId) => {
      const found = mock.hosts.find((h) => h.relayId === relayId);
      if (found) currentHost = found;
    };
  });
}
