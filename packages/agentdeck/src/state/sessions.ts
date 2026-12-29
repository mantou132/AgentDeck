import { TapSwipeoutElement } from '@mantou/tap-ui/elements/swipeout';
import { Toast } from '@mantou/tap-ui/elements/toast';
import {
  type AuthMethodInfo,
  type CreatedSession,
  REMOTE_APP_PANEL_CONTEXT,
  type SessionEvent,
  type SessionStateUpdate,
  type UserInput,
} from 'src/agent/api';
import { RpcError } from 'src/agent/rpc';
import { agentApi, reconnectTransport, waitForHostSync } from 'src/agent/transport';
import { toPromptAttachment } from 'src/attachment/prompt';
import type { Attachment } from 'src/attachment/types';
import type { RpcErrorCode } from 'src/bindings/RpcErrorCode';
import { draftKey, removeDraft } from 'src/composer/drafts';
import { i18n } from 'src/i18n';
import { getConfigSelects, getConfigValues, withConfigValue } from 'src/session/config-options';
import { completeThought, finishStreaming, reduceSessionEvent } from 'src/session/events';
import { getSortedSessionGroups } from 'src/session/groups';
import type { ChatMessage, DeckSession, SessionOptions, Subagent, TextMessage } from 'src/session/types';
import {
  readCachedSession,
  readCachedSessions,
  removeCachedSession,
  writeCachedSession,
  writeCachedSessions,
} from 'src/state/cache';
import {
  applyConfigSelection,
  applyRemoteConfig,
  cacheConfigOptions,
  getDraftOptions,
  saveConfigDefault,
  setAgentCommands,
} from 'src/state/config-options';
import {
  agentdeckStore,
  getMessages,
  getRuntime,
  hostAgents,
  isConnecting,
  isTurnRunning,
  messagesStore,
  patchSession,
  removeRuntime,
  runningSessionIds,
  sessionsStore,
  sessionTreeIds,
  setMessages,
  showErrorToast,
  updateRuntime,
  updateSessionOptions,
} from 'src/state/store';
import { clearTaskPermission, getRunningTask, showTaskPermission } from 'src/state/tasks';
import {
  clearUserInput,
  replaceSessionUserInputs,
  settleUserInput,
  showElicitation,
  showPermission,
} from 'src/state/user-input';
import { loadSessionWidgetStates, removeSessionWidgetStates } from 'src/state/widget-state';

/** Banner text for a failed agent call; an agent whose login expired gets a sign-in hint. */
const formatAgentError = (message: string, code?: RpcErrorCode) => {
  if (code === 'auth_required') return i18n.get('error.agentAuthRequired');
  if (code === 'session_not_found') return i18n.get('error.agentSessionNotFound');
  if (code === 'quota_exceeded') return i18n.get('error.agentQuotaExceeded');
  return message;
};

const extractAuthMethods = (data: unknown): AuthMethodInfo[] => {
  if (!data || typeof data !== 'object' || !('authMethods' in data)) return [];
  const raw = (data as { authMethods?: unknown }).authMethods;
  return Array.isArray(raw) ? (raw as AuthMethodInfo[]) : [];
};

const rpcErrorPatch = (error: unknown, fallback: string) => {
  if (error instanceof RpcError && error.code === 'auth_required') {
    return { error: i18n.get('error.agentAuthRequired'), authMethods: extractAuthMethods(error.data) };
  }
  if (error instanceof RpcError && error.code === 'session_not_found') {
    return { error: i18n.get('error.agentSessionNotFound'), authMethods: undefined };
  }
  if (error instanceof RpcError && error.code === 'quota_exceeded') {
    return { error: i18n.get('error.agentQuotaExceeded'), authMethods: undefined };
  }
  return { error: error instanceof Error ? error.message : fallback, authMethods: undefined };
};

const sendTurnPrompt = (
  session: DeckSession,
  { id, text, attachments = [], voiceChat }: Pick<TextMessage, 'id' | 'text' | 'attachments' | 'voiceChat'>,
) =>
  agentApi.prompt({
    agent: session.agent,
    sessionId: session.sessionId,
    prompt: text,
    attachments: attachments.map(toPromptAttachment),
    voiceChat,
    clientMessageId: id,
  });

const cancelTurnPrompt = async (session: DeckSession, childSessionId?: string) => {
  const result = await agentApi.cancelPrompt(session.sessionId, session.agent, childSessionId);
  if (result.cancelled === false) {
    throw new Error(i18n.get('error.cannotStopTask'));
  }
};

let sessionsRequest = 0;
let loadRequest = 0;
let remoteGeneration = 0;
let createRequest = 0;

/** Sessions with an `openSession` RPC in flight, buffering live `agent_session_event` notifications until it settles. */
const pendingOpenEvents = new Map<string, Array<{ epoch: string; event: SessionEvent }>>();
/** Client message IDs rendered optimistically on this device, used to dedupe echoed `user_message_chunk`s. */
const optimisticMessageIds = new Map<string, Set<string>>();
/** Pending-session creation tokens, invalidated if creation is cancelled or closed. */
const creatingTokens = new Map<string, number>();
/** Refcount of mounted session pages viewing each session id (used for reconnect resync & unsubscribe). */
const openPages = new Map<string, number>();
/** In-flight IndexedDB cache reads keyed by session id, shared by concurrent opens. */
const hydratingSessions = new Map<string, Promise<boolean>>();
/** Desired `unread` values awaiting daemon acknowledgement (offline changes or in-flight RPCs). */
const pendingUnread = new Map<string, { agent: string; unread: boolean; token: number }>();
let unreadRequest = 0;

const clearSessionTransient = (sessionId: string) => {
  pendingOpenEvents.delete(sessionId);
  optimisticMessageIds.delete(sessionId);
  creatingTokens.delete(sessionId);
  hydratingSessions.delete(sessionId);
  pendingUnread.delete(sessionId);
};

const sanitizeCachedMessages = (messages: ChatMessage[]) =>
  finishStreaming(messages.filter((message) => !('failed' in message && message.failed)));

const persistSessionSnapshot = (sessionId: string) => {
  const relayId = agentdeckStore.settings.relayId;
  const session = getSession(sessionId);
  const runtime = getRuntime(sessionId);
  if (!relayId || !session || session.pendingCreation || runtime.load !== 'loaded') return;
  const subagents = runtime.subagents;
  const subagentIds = subagents ? Object.keys(subagents) : [];
  const subagentMessages = subagentIds.length
    ? Object.fromEntries(subagentIds.map((id) => [id, sanitizeCachedMessages(getMessages(id))]))
    : undefined;
  // Only store `(epoch, lastSeq)` while idle so a restart mid-turn forces a clean full replay instead of splitting a streaming message.
  const idle = !isTurnRunning(sessionId);
  writeCachedSession(relayId, session.agent, sessionId, {
    messages: sanitizeCachedMessages(getMessages(sessionId)),
    subagents,
    subagentMessages,
    options: runtime.options,
    ...(idle ? { epoch: runtime.epoch, lastSeq: runtime.lastSeq } : {}),
  }).catch(console.error);
};

const hydrateSessionCache = (sessionId: string, session: DeckSession): Promise<boolean> => {
  const runtime = getRuntime(sessionId);
  if (runtime.load !== 'idle' || runtime.cached) return Promise.resolve(Boolean(runtime.cached));
  const inflight = hydratingSessions.get(sessionId);
  if (inflight) return inflight;
  const relayId = agentdeckStore.settings.relayId;
  const generation = remoteGeneration;
  const promise = Promise.all([
    readCachedSession(relayId, session.agent, sessionId),
    loadSessionWidgetStates(sessionId),
  ])
    .then(([cached]) => {
      if (!cached || generation !== remoteGeneration) return false;
      const current = getRuntime(sessionId);
      if (current.load !== 'idle' || current.cached || getMessages(sessionId).length > 0) return false;
      setMessages(sessionId, cached.messages);
      if (cached.subagentMessages) {
        for (const [childId, messages] of Object.entries(cached.subagentMessages)) {
          setMessages(childId, messages);
        }
      }
      updateRuntime(sessionId, {
        cached: true,
        epoch: cached.epoch,
        lastSeq: cached.lastSeq,
        options: cached.options,
        subagents: cached.subagents,
      });
      return true;
    })
    .catch((error) => {
      console.error('Failed to read session cache:', error);
      return false;
    })
    .finally(() => {
      if (hydratingSessions.get(sessionId) === promise) hydratingSessions.delete(sessionId);
    });
  hydratingSessions.set(sessionId, promise);
  return promise;
};

const finishSessionTree = (sessionId: string) => {
  for (const id of sessionTreeIds(sessionId)) {
    setMessages(id, finishStreaming(getMessages(id)));
  }
};

/** Subagent `childSessionId` of `sessionId` was announced, or what is known about it changed. */
const applySubagentUpdate = (sessionId: string, childSessionId: string, patch: Partial<Subagent>) => {
  const { subagents } = getRuntime(sessionId);
  updateRuntime(sessionId, {
    subagents: { ...subagents, [childSessionId]: { ...subagents?.[childSessionId], ...patch } },
  });
  // The host has cancelled its requests.
  if (patch.state?.state === 'idle' && patch.state.stopReason === 'cancelled')
    settleUserInput(sessionId, childSessionId);
};

/**
 * Applies one reduced event to the message timeline and runtime metadata.
 * Updates of subagents (`childSessionId`, nested ones too) are kept under their own session id and belong to
 * the root session `sessionId`: they never change its session, options or commands.
 */
const applyReducedEvent = (sessionId: string, event: SessionEvent, streaming: boolean) => {
  const subagentId = event.event === 'session_update' ? event.childSessionId : undefined;
  const target = subagentId || sessionId;
  const { options } = getRuntime(sessionId);
  const agent = getSession(sessionId)?.agent ?? agentdeckStore.settings.agent;
  const reduction = reduceSessionEvent(getMessages(target), event, {
    agent,
    streaming,
    options,
    subagentId,
    optimisticMessageIds: subagentId ? undefined : optimisticMessageIds.get(sessionId),
  });
  if (!reduction) return;
  if (reduction.messages) {
    setMessages(target, reduction.messages);
  }
  if (reduction.subagent) applySubagentUpdate(sessionId, reduction.subagent.sessionId, reduction.subagent.patch);
  if (subagentId) return;
  if (reduction.sessionPatch) patchSession(sessionId, reduction.sessionPatch);
  if (reduction.optionsPatch) updateSessionOptions(sessionId, reduction.optionsPatch);
  if (reduction.commands) setAgentCommands(agent, reduction.commands);
};

/** Public helper for applying a live `agent_session_event` notification from the daemon. */
export const handleSessionEvent = (sessionId: string, epoch: string, event: SessionEvent) => {
  const buffer = pendingOpenEvents.get(sessionId);
  if (buffer) {
    buffer.push({ epoch, event });
    return;
  }
  const runtime = getRuntime(sessionId);
  if (!runtime.subscribed) return;
  if (runtime.epoch && runtime.epoch !== epoch) {
    ensureSessionLoaded(sessionId, { force: true });
    return;
  }
  if (runtime.lastSeq !== undefined && event.seq <= runtime.lastSeq) return;
  if (runtime.epoch === epoch && runtime.lastSeq !== undefined && event.seq > runtime.lastSeq + 1) {
    ensureSessionLoaded(sessionId, { force: true });
    return;
  }

  if (event.event === 'turn_started') {
    applyReducedEvent(sessionId, event, true);
    updateRuntime(sessionId, {
      epoch,
      lastSeq: event.seq,
      running: true,
      error: '',
      authMethods: undefined,
      suggestion: '',
    });
    return;
  }
  if (event.event === 'turn_ended') {
    finishSessionTree(sessionId);
    settleUserInput(sessionId);
    const completed = !event.error && event.stopReason !== 'cancelled';
    updateRuntime(sessionId, {
      epoch,
      lastSeq: event.seq,
      running: false,
      ...(event.error
        ? {
            error: formatAgentError(event.error, event.code),
            authMethods: event.code === 'auth_required' ? (event.authMethods ?? []) : undefined,
          }
        : {}),
      ...(completed ? { unread: true } : {}),
    });
    persistSessionSnapshot(sessionId);
    return;
  }
  applyReducedEvent(sessionId, event, Boolean(runtime.running));
  updateRuntime(sessionId, { epoch, lastSeq: event.seq });
};

/** Applies a broadcast `agent_session_state` notification (turn start/end or metadata change). */
export const handleSessionState = (state: SessionStateUpdate) => {
  const { sessionId, agent, title, updatedAt } = state;
  if (getRunningTask(sessionId)) return;

  const prev = getRuntime(sessionId);
  const existing = getSession(sessionId);

  if (!existing && agent === agentdeckStore.settings.agent && state.cwd) {
    const nextSession: DeckSession = {
      agent,
      sessionId,
      cwd: state.cwd,
      title,
      updatedAt: updatedAt || new Date().toISOString(),
    };
    const nextSessions = mergeSessionsWithActive(sessionsStore.sessions, [nextSession]);
    sessionsStore({
      sessions: nextSessions,
      sessionGroups: getSortedSessionGroups(nextSessions, sessionsStore.sessionGroups),
    });
    updateRuntime(sessionId, { session: nextSession });
  } else if (existing && (title || updatedAt)) {
    patchSession(sessionId, {
      ...(title ? { title } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    });
  }

  // Subscribed sessions receive turn_started / turn_ended on the sequenced event stream;
  // applying unsequenced state broadcasts here can re-mark unread or race with a newly started turn.
  if (prev.subscribed) return;

  if (!state.running) {
    settleUserInput(sessionId);
    finishSessionTree(sessionId);
  }

  updateRuntime(sessionId, {
    running: state.running,
    ...(state.completed ? { unread: true } : {}),
    ...(state.error
      ? {
          error: formatAgentError(state.error, state.code),
          authMethods: state.code === 'auth_required' ? (state.authMethods ?? []) : undefined,
        }
      : state.running
        ? { error: '', authMethods: undefined, suggestion: '' }
        : {}),
  });
};

/** Cancel subagent `childSessionId`'s current work; the agent reports it `idle` / `cancelled` when it stopped. */
export const cancelSubagent = async (sessionId: string, childSessionId: string) => {
  const session = getSession(sessionId);
  if (!session) return;
  try {
    await cancelTurnPrompt(session, childSessionId);
  } catch (error) {
    showErrorToast(error instanceof Error ? error.message : i18n.get('error.cancelTaskFailed'));
  }
};

/** Shows a broadcast permission request or elicitation on the matching task or session. */
export const showUserInput = ({ method, params }: UserInput) => {
  if (method === 'agent_permission_request' && showTaskPermission(params)) return;
  const session = getSession(params.sessionId);
  if (session && session.agent !== params.agent) return;
  if (!session && params.agent !== agentdeckStore.settings.agent) return;
  if (method === 'agent_permission_request') showPermission(params);
  else showElicitation(params);
};

/** Dismisses a permission request or elicitation answered on another device or cancelled by the host. */
export const handleUserInputResolved = (sessionId: string, requestId: string) => {
  clearTaskPermission(requestId);
  clearUserInput(sessionId, requestId);
};

/** Marks all local subscriptions stale when the connection leaves `connected`. */
export const markAllUnsubscribed = () => {
  let changed = false;
  const runtimes = { ...sessionsStore.runtimes };
  for (const [sessionId, runtime] of Object.entries(runtimes)) {
    if (runtime.subscribed) {
      runtimes[sessionId] = { ...runtime, subscribed: false };
      changed = true;
    }
  }
  if (changed) sessionsStore({ runtimes });
};

const cachedSessionList = () => {
  const { relayId, agent } = agentdeckStore.settings;
  const sessions = readCachedSessions(relayId, agent);
  return { sessions, sessionGroups: getSortedSessionGroups(sessions, []) };
};

export const resetRemoteState = () => {
  sessionsRequest += 1;
  loadRequest += 1;
  remoteGeneration += 1;
  pendingOpenEvents.clear();
  optimisticMessageIds.clear();
  creatingTokens.clear();
  openPages.clear();
  hydratingSessions.clear();
  pendingUnread.clear();
  sessionsStore({
    ...cachedSessionList(),
    sessionsLoading: false,
    sessionsLoaded: false,
    sessionsError: '',
    sessionSkillsSupported: false,
    sessionForkSupported: false,
    sessionsAuthMethods: undefined,
    runtimes: {},
  });
  messagesStore({ bySession: {} });
};

/** Switching agents on the same host only swaps the list; runtimes keep tracking turns still running. */
export const resetSessionList = () => {
  sessionsRequest += 1;
  sessionsStore({
    ...cachedSessionList(),
    sessionsLoading: false,
    sessionsLoaded: false,
    sessionsError: '',
    sessionSkillsSupported: false,
    sessionForkSupported: false,
    sessionsAuthMethods: undefined,
  });
};

const persistSessionList = (sessions: DeckSession[]) => {
  const { relayId, agent } = agentdeckStore.settings;
  writeCachedSessions(relayId, agent, sessions);
};

export const mergeSessionsWithActive = (
  remoteSessions: DeckSession[],
  activeList: Iterable<DeckSession>,
): DeckSession[] => {
  const remoteMap = new Map(remoteSessions.map((s) => [s.sessionId, s]));
  const merged: DeckSession[] = [...remoteSessions];

  for (const active of activeList) {
    const activeUpdatedAt = active.updatedAt || new Date().toISOString();
    const activeSession: DeckSession = { ...active, updatedAt: activeUpdatedAt };
    const existing = remoteMap.get(active.sessionId);
    if (existing) {
      const localTime = Date.parse(activeUpdatedAt) || 0;
      const remoteTime = Date.parse(existing.updatedAt || '') || 0;
      const index = merged.findIndex((s) => s.sessionId === active.sessionId);
      if (index !== -1) {
        merged[index] = {
          ...existing,
          ...activeSession,
          updatedAt: localTime >= remoteTime ? activeUpdatedAt : existing.updatedAt,
        };
      }
    } else {
      merged.unshift(activeSession);
    }
  }

  return merged;
};

/** Created or active sessions with a running turn, which the remote list may not have yet. */
const runningLocalSessions = () =>
  Object.values(sessionsStore.runtimes).flatMap(({ session, running }) =>
    session && running && !session.pendingCreation && session.agent === agentdeckStore.settings.agent ? [session] : [],
  );

agentApi.setAgentStatusHandler((agent, status) => {
  const { [agent]: _, ...rest } = sessionsStore.agentStatus;
  sessionsStore({ agentStatus: status ? { ...rest, [agent]: status } : rest });
});

/** What the host is doing with `agent` before a session call can run, or `''`. */
export const getAgentStatusText = (agent: string) => {
  const status = sessionsStore.agentStatus[agent];
  if (!status) return '';
  const name = hostAgents().find((item) => item.id === agent)?.name || agent;
  return i18n.get(status === 'installing' ? 'agentStatus.installing' : 'agentStatus.starting', name);
};

/** Manual retry: restarts a stalled connection, but only hurries an automatic reconnect instead of restarting it. */
const reconnect = () => reconnectTransport(!isConnecting());

export const refreshSessions = async () => {
  if (agentdeckStore.connection !== 'connected') {
    reconnect();
    return;
  }
  const request = ++sessionsRequest;
  const agent = agentdeckStore.settings.agent;
  sessionsStore({ sessionsLoading: true, sessionsError: '', sessionsAuthMethods: undefined });
  try {
    const { sessions, sessionSkillsSupported, sessionForkSupported } = await agentApi.listSessions(agent);
    if (request !== sessionsRequest || agent !== agentdeckStore.settings.agent) return;
    const valid = sessions.filter(
      (session) => typeof session.sessionId === 'string' && typeof session.cwd === 'string',
    );
    const normalized = valid.map(({ unread: _, ...session }) => ({ ...session, agent }));
    const merged = mergeSessionsWithActive(normalized, runningLocalSessions());
    const prevGroups = sessionsStore.sessionsLoaded ? sessionsStore.sessionGroups : [];
    const runtimes = { ...sessionsStore.runtimes };
    let runtimesChanged = false;
    for (const session of valid) {
      if (isTurnRunning(session.sessionId) || pendingUnread.has(session.sessionId)) continue;
      const nextUnread = Boolean(session.unread);
      const current = runtimes[session.sessionId];
      if (Boolean(current?.unread) !== nextUnread) {
        runtimes[session.sessionId] = { ...(current ?? { load: 'idle' }), unread: nextUnread };
        runtimesChanged = true;
      }
    }
    sessionsStore({
      sessions: merged,
      sessionGroups: getSortedSessionGroups(merged, prevGroups),
      sessionsLoaded: true,
      sessionsLoading: false,
      sessionSkillsSupported,
      sessionForkSupported,
      sessionsAuthMethods: undefined,
      ...(runtimesChanged ? { runtimes } : {}),
    });
    persistSessionList(merged);
  } catch (error) {
    if (request !== sessionsRequest) return;
    let fallbackSessions = sessionsStore.sessions;
    let fallbackGroups = sessionsStore.sessionGroups;
    const running = runningLocalSessions();
    if (!sessionsStore.sessionsLoaded && running.length > 0) {
      fallbackSessions = running;
      fallbackGroups = getSortedSessionGroups(fallbackSessions, []);
    }
    const patch = rpcErrorPatch(error, i18n.get('error.fetchSessionsFailed'));
    sessionsStore({
      sessions: fallbackSessions,
      sessionGroups: fallbackGroups,
      sessionsLoading: false,
      sessionsLoaded: true,
      sessionsError: patch.error,
      sessionsAuthMethods: patch.authMethods,
    });
  }
};

/** Reconciles running sessions and pending user inputs against the daemon after connecting. */
export const syncActiveSessions = async () => {
  if (agentdeckStore.connection !== 'connected') return;
  const generation = remoteGeneration;
  const { sessions, userInputs = [] } = await agentApi.listActiveSessions();
  if (generation !== remoteGeneration) return;

  let settled = false;
  const activeIds = new Set(sessions.map((item) => item.sessionId));
  for (const sessionId of runningSessionIds()) {
    const runtime = getRuntime(sessionId);
    if (runtime.creating || activeIds.has(sessionId)) continue;
    settleUserInput(sessionId);
    finishSessionTree(sessionId);
    updateRuntime(sessionId, { running: false });
    settled = true;
  }

  const currentAgentActive: DeckSession[] = [];
  for (const active of sessions) {
    if (getRunningTask(active.sessionId)) continue;
    const { title, updatedAt } = active;
    const existing = getSession(active.sessionId);
    const session: DeckSession | undefined = existing
      ? { ...existing, ...(title ? { title } : {}), ...(updatedAt ? { updatedAt } : {}) }
      : active.cwd
        ? {
            agent: active.agent,
            sessionId: active.sessionId,
            cwd: active.cwd,
            title,
            updatedAt: updatedAt || new Date().toISOString(),
          }
        : undefined;
    updateRuntime(active.sessionId, { running: true, ...(session ? { session } : {}) });
    if (session && active.agent === agentdeckStore.settings.agent) {
      currentAgentActive.push(session);
    }
  }

  if (currentAgentActive.length) {
    const merged = mergeSessionsWithActive(sessionsStore.sessions, currentAgentActive);
    sessionsStore({
      sessions: merged,
      sessionGroups: getSortedSessionGroups(merged, sessionsStore.sessionGroups),
    });
  }

  for (const input of userInputs) showUserInput(input);
  // If `refreshSessions` already returned before we cleared a finished turn, re-fetch so its
  // daemon-persisted `unread` / `updatedAt` are not skipped by the `isTurnRunning` guard.
  if (settled && !sessionsStore.sessionsLoading) refreshSessions();
};

export const getSession = (sessionId: string): DeckSession | undefined =>
  sessionsStore.sessions.find((session) => session.sessionId === sessionId) ?? getRuntime(sessionId).session;

const removeSessionLocally = (sessionId: string) => {
  const session = getSession(sessionId);
  clearSessionTransient(sessionId);
  openPages.delete(sessionId);
  if (session) {
    removeDraft(draftKey(session)).catch(console.error);
    removeSessionWidgetStates(sessionId).catch(console.error);
    if (!session.pendingCreation) {
      removeCachedSession(agentdeckStore.settings.relayId, session.agent, sessionId).catch(console.error);
    }
  }
  removeRuntime(sessionId);
  const sessions = sessionsStore.sessions.filter((item) => item.sessionId !== sessionId);
  sessionsStore({
    sessions,
    sessionGroups: getSortedSessionGroups(sessions, sessionsStore.sessionGroups),
    sessionsLoading: false,
  });
  persistSessionList(sessions);
};

/** Removes a session deleted on another device or by a scheduled task cleanup. */
export const handleSessionDeleted = (sessionId: string) => {
  if (!getSession(sessionId)) return;
  sessionsRequest += 1;
  removeSessionLocally(sessionId);
};

/** Applies an `agent_session_unread` broadcast from the daemon (synced across devices). */
export const handleSessionUnread = (agent: string, sessionId: string, unread: boolean) => {
  if (agent !== agentdeckStore.settings.agent) return;
  if (unread && isTurnRunning(sessionId)) return;
  if (Boolean(getRuntime(sessionId).unread) === unread) return;
  updateRuntime(sessionId, { unread });
};

const flushPendingUnread = (sessionId: string) => {
  const entry = pendingUnread.get(sessionId);
  if (!entry || agentdeckStore.connection !== 'connected') return;
  const { agent, unread, token } = entry;
  agentApi
    .setSessionUnread(agent, sessionId, unread)
    .then(() => {
      if (pendingUnread.get(sessionId)?.token === token) pendingUnread.delete(sessionId);
    })
    .catch(() => {});
};

/** Flushes unread changes made while disconnected or whose previous RPC failed before reconnect. */
export const flushPendingUnreads = () => {
  for (const sessionId of pendingUnread.keys()) {
    flushPendingUnread(sessionId);
  }
};

/** Marks a session read or unread locally and persists the change on the daemon. */
export const setSessionUnread = (sessionId: string, unread: boolean) => {
  if (unread && isTurnRunning(sessionId)) return;
  updateRuntime(sessionId, { unread });
  const session = getSession(sessionId);
  if (session && !session.pendingCreation) {
    pendingUnread.set(sessionId, { agent: session.agent, unread, token: ++unreadRequest });
    flushPendingUnread(sessionId);
  }
};

export const deleteSession = async (sessionId: string) => {
  const session = getSession(sessionId);
  if (!session || session.pendingCreation || getRuntime(sessionId).deleting) return;
  if (agentdeckStore.connection !== 'connected') {
    Toast.open('error', i18n.get('error.remoteNotConnected'));
    return;
  }
  const { agent, relayId, relayUrl } = agentdeckStore.settings;
  const isCurrentHost = () =>
    agent === agentdeckStore.settings.agent &&
    relayId === agentdeckStore.settings.relayId &&
    relayUrl === agentdeckStore.settings.relayUrl;
  updateRuntime(sessionId, { deleting: true });
  try {
    agentApi.deleteSession(session.agent, sessionId).catch(() => {});
    await TapSwipeoutElement.activeSwipeout?.dismiss();

    if (!isCurrentHost()) return;

    // A list request started before deletion must not restore the removed row.
    sessionsRequest += 1;
    removeSessionLocally(sessionId);
  } catch (error) {
    if (isCurrentHost()) {
      showErrorToast(error instanceof Error ? error.message : String(error));
      updateRuntime(sessionId, { deleting: false });
    }
  }
};

/** Explicitly closes the session on the daemon (cancels any active turn and releases the actor). */
export const closeSession = async (sessionId: string) => {
  const session = getSession(sessionId);
  if (session?.pendingCreation) {
    // A creation still in flight sees its token gone and closes the created session.
    creatingTokens.delete(sessionId);
    removeRuntime(sessionId);
    return;
  }
  clearSessionTransient(sessionId);
  settleUserInput(sessionId);
  finishSessionTree(sessionId);
  updateRuntime(sessionId, {
    load: 'idle',
    cached: false,
    loadToken: undefined,
    running: false,
    subscribed: false,
    needsReload: false,
    epoch: undefined,
    lastSeq: undefined,
    unread: false,
    error: '',
  });
  if (session) {
    removeCachedSession(agentdeckStore.settings.relayId, session.agent, sessionId).catch(console.error);
  }

  if (session && agentdeckStore.connection === 'connected') {
    try {
      await agentApi.closeSession(session.agent, sessionId);
    } catch (error) {
      console.error(error);
    }
  }
};

/** Unsubscribes this device from live events of `sessionId` without closing or cancelling the remote session. */
export const unsubscribeSession = (sessionId: string) => {
  const runtime = getRuntime(sessionId);
  if (!runtime.subscribed) return;
  persistSessionSnapshot(sessionId);
  updateRuntime(sessionId, { subscribed: false });
  const session = getSession(sessionId);
  if (session && !session.pendingCreation && agentdeckStore.connection === 'connected') {
    agentApi.unsubscribeSession(session.agent, sessionId).catch(() => {});
  }
};

/** Tracks a mounted session page so reconnects resync it and unmounting unsubscribes it. */
export const trackSessionPage = (sessionId: string) => {
  if (!sessionId || sessionId.startsWith('pending-')) return () => {};
  openPages.set(sessionId, (openPages.get(sessionId) ?? 0) + 1);
  return () => {
    const next = (openPages.get(sessionId) ?? 1) - 1;
    if (next <= 0) {
      openPages.delete(sessionId);
      unsubscribeSession(sessionId);
    } else {
      openPages.set(sessionId, next);
    }
  };
};

/** Resubscribes and incrementally catches up every currently open session page after a reconnect. */
export const resyncOpenSessions = () => {
  for (const sessionId of openPages.keys()) {
    ensureSessionLoaded(sessionId, { force: true });
  }
};

export type CreateSessionInput = {
  agent: string;
  cwd: string;
};

export const createPendingSession = ({ agent, cwd }: CreateSessionInput): DeckSession => {
  const session: DeckSession = {
    agent,
    sessionId: `pending-${crypto.randomUUID()}`,
    cwd,
    title: i18n.get('session.newSession'),
    pendingCreation: true,
    updatedAt: new Date().toISOString(),
  };
  updateRuntime(session.sessionId, { session, load: 'loaded', options: getDraftOptions(agent) });
  return session;
};

/** The page drops its pending session once it no longer shows it. */
export const discardPendingSession = (sessionId: string) => {
  if (getRuntime(sessionId).session?.pendingCreation) {
    creatingTokens.delete(sessionId);
    removeRuntime(sessionId);
  }
};

/**
 * Idempotently opens and subscribes to a session on the daemon.
 * - First open (or after `closeSession`): loads history and subscribes.
 * - Re-entering an unsubscribed session or reconnecting: sends `sinceEpoch`/`sinceSeq` to replay only missed events
 *   without wiping the timeline or cancelling any running turn.
 */
export const ensureSessionLoaded = async (sessionId: string, options?: { force?: boolean }) => {
  const force = Boolean(options?.force);
  const initialRuntime = getRuntime(sessionId);
  if (!force && initialRuntime.load === 'loaded' && initialRuntime.subscribed) return;
  if (!force && (initialRuntime.load === 'loading' || initialRuntime.load === 'failed')) return;
  if (pendingOpenEvents.has(sessionId) && !force) return;

  const session = getSession(sessionId);
  if (!session || session.pendingCreation) return;
  if (agentdeckStore.connection !== 'connected') {
    if (initialRuntime.load === 'idle') await hydrateSessionCache(sessionId, session);
    return;
  }

  const token = ++loadRequest;
  const isCurrent = () => getRuntime(sessionId).loadToken === token;
  const tracked = openPages.has(sessionId);

  pendingOpenEvents.set(sessionId, []);
  updateRuntime(sessionId, { loadToken: token, error: '' });

  if (initialRuntime.load === 'idle' && !initialRuntime.cached) {
    await hydrateSessionCache(sessionId, session);
    if (!isCurrent()) return;
    if (agentdeckStore.connection !== 'connected') {
      pendingOpenEvents.delete(sessionId);
      return;
    }
  }

  const runtime = getRuntime(sessionId);
  const hadLoaded = runtime.load === 'loaded';
  const hasSnapshot = hadLoaded || Boolean(runtime.cached);
  const sinceEpoch = hasSnapshot ? runtime.epoch : undefined;
  const sinceSeq = hasSnapshot && sinceEpoch ? (runtime.lastSeq ?? 0) : undefined;
  const wasRunning = Boolean(runtime.running);

  if (!hasSnapshot) {
    const ids = sessionTreeIds(sessionId);
    optimisticMessageIds.delete(sessionId);
    updateRuntime(sessionId, { load: 'loading', loadToken: token, error: '', subagents: undefined });
    for (const id of ids) setMessages(id, []);
  } else if (!hadLoaded) {
    updateRuntime(sessionId, { load: 'loading', loadToken: token, error: '' });
  } else {
    updateRuntime(sessionId, { loadToken: token, error: '' });
  }

  const replayEvents: SessionEvent[] = [];
  try {
    const opened = await agentApi.openSession({
      agent: session.agent,
      sessionId,
      cwd: session.cwd,
      sinceEpoch,
      sinceSeq,
      onEvent: (event) => {
        if (isCurrent()) replayEvents.push(event);
      },
      panelContext: REMOTE_APP_PANEL_CONTEXT,
    });
    if (!isCurrent()) return;

    if (opened.fullReplay) {
      const ids = sessionTreeIds(sessionId);
      optimisticMessageIds.delete(sessionId);
      updateRuntime(sessionId, { subagents: undefined });
      for (const id of ids) setMessages(id, []);
    }

    let inTurn = opened.fullReplay ? false : wasRunning;
    let lastSeq = opened.fullReplay ? 0 : (sinceSeq ?? 0);
    let lastTurnError = '';
    let completedTurn = false;

    for (const event of replayEvents) {
      if (event.seq <= lastSeq) continue;
      if (event.event === 'turn_started') {
        inTurn = true;
        lastTurnError = '';
        completedTurn = false;
      }
      applyReducedEvent(sessionId, event, inTurn);
      if (event.event === 'turn_ended') {
        inTurn = false;
        completedTurn = !event.error && event.stopReason !== 'cancelled';
        if (event.error) lastTurnError = formatAgentError(event.error, event.code);
      }
      lastSeq = event.seq;
    }

    lastSeq = Math.max(lastSeq, opened.seq ?? 0);
    let running = Boolean(opened.running);

    // The snapshot supersedes replay, but buffered live events are newer.
    updateRuntime(sessionId, { options: { modes: opened.modes, configOptions: opened.configOptions ?? [] } });
    const buffered = (pendingOpenEvents.get(sessionId) ?? [])
      .filter((item) => item.epoch === opened.epoch && item.event.seq > lastSeq)
      .sort((a, b) => a.event.seq - b.event.seq);
    pendingOpenEvents.delete(sessionId);

    for (const { event } of buffered) {
      if (event.seq <= lastSeq) continue;
      if (event.event === 'turn_started') {
        running = true;
        lastTurnError = '';
        completedTurn = false;
      }
      applyReducedEvent(sessionId, event, running);
      if (event.event === 'turn_ended') {
        running = false;
        completedTurn = !event.error && event.stopReason !== 'cancelled';
        if (event.error) lastTurnError = formatAgentError(event.error, event.code);
      }
      lastSeq = event.seq;
    }

    if (!running) {
      finishSessionTree(sessionId);
    }

    const shouldMarkUnread = wasRunning && !running && completedTurn && !pendingUnread.has(sessionId);
    updateRuntime(sessionId, {
      load: 'loaded',
      cached: false,
      subscribed: true,
      needsReload: false,
      epoch: opened.epoch,
      lastSeq,
      running,
      ...(shouldMarkUnread ? { unread: true } : {}),
      steeringSupported: Boolean(opened.steeringSupported),
      suggestion: opened.suggestion ?? '',
      error: lastTurnError,
    });
    replaceSessionUserInputs(sessionId, opened.userInputs ?? []);
    if (tracked && !openPages.has(sessionId)) {
      unsubscribeSession(sessionId);
    }

    patchSession(sessionId, {
      ...(opened.title ? { title: opened.title } : {}),
      ...(opened.updatedAt ? { updatedAt: opened.updatedAt } : {}),
    });

    cacheConfigOptions(session.agent, getRuntime(sessionId).options, 'open');
    persistSessionSnapshot(sessionId);
  } catch (error) {
    if (!isCurrent()) return;
    pendingOpenEvents.delete(sessionId);
    updateRuntime(sessionId, {
      load: hadLoaded ? 'loaded' : 'failed',
      subscribed: false,
      ...rpcErrorPatch(error, i18n.get('error.loadSessionFailed')),
    });
  }
};

export const retrySessionLoad = (sessionId: string) => {
  if (agentdeckStore.connection !== 'connected') {
    reconnect();
    return;
  }
  const runtime = getRuntime(sessionId);
  if (runtime.load === 'failed') {
    updateRuntime(sessionId, { load: 'idle', error: '', authMethods: undefined });
  }
  return ensureSessionLoaded(sessionId, { force: true });
};

/** Clears auth errors for `agent` after a successful remote login and reloads active views. */
export const handleAgentLoggedIn = (agent: string) => {
  const runtimes = { ...sessionsStore.runtimes };
  let changed = false;
  for (const [sessionId, runtime] of Object.entries(runtimes)) {
    const session = getSession(sessionId);
    if ((session?.agent ?? agentdeckStore.settings.agent) !== agent || !runtime.authMethods) continue;
    runtimes[sessionId] = { ...runtime, error: '', authMethods: undefined };
    changed = true;
  }
  if (changed) sessionsStore({ runtimes });
  if (agent === agentdeckStore.settings.agent) {
    sessionsStore({ sessionsError: '', sessionsAuthMethods: undefined });
    refreshSessions();
  }
  for (const sessionId of openPages.keys()) {
    const session = getSession(sessionId);
    const runtime = getRuntime(sessionId);
    if (session?.agent === agent && runtime.load === 'failed') retrySessionLoad(sessionId);
  }
};

const recordOptimisticMessage = (sessionId: string, clientMessageId: string) => {
  let ids = optimisticMessageIds.get(sessionId);
  if (!ids) {
    ids = new Set();
    optimisticMessageIds.set(sessionId, ids);
  }
  ids.add(clientMessageId);
};

const startPromptOnSession = (
  session: DeckSession,
  userMessage: TextMessage,
  onFailed?: () => void,
  steering = false,
) => {
  const { sessionId } = session;
  const now = new Date().toISOString();
  const activeSession: DeckSession = { ...session, updatedAt: now };
  patchSession(sessionId, { updatedAt: now });
  updateRuntime(sessionId, {
    session: activeSession,
    running: true,
    unread: false,
    error: '',
    authMethods: undefined,
    suggestion: '',
  });
  sendTurnPrompt(session, userMessage).catch((error) => {
    optimisticMessageIds.get(sessionId)?.delete(userMessage.id);
    updateRuntime(sessionId, {
      ...(steering ? {} : { running: false }),
      ...rpcErrorPatch(error, i18n.get('error.sendMessageFailed')),
    });
    setMessages(
      sessionId,
      getMessages(sessionId).map((message) => (message.id === userMessage.id ? { ...message, failed: true } : message)),
    );
    onFailed?.();
  });
};

/**
 * Creates the remote session on the first send. The pending session stays until the page has switched to the
 * returned session and discards it, so the page never renders without a session.
 */
export const promotePendingSession = async (
  pendingSession: DeckSession,
  text: string,
  attachments: Attachment[] = [],
  onFailed?: () => void,
  voiceChat?: boolean,
): Promise<DeckSession | null> => {
  const pendingId = pendingSession.sessionId;
  if (agentdeckStore.connection !== 'connected') {
    updateRuntime(pendingId, { error: i18n.get('error.remoteNotConnectedCreate') });
    onFailed?.();
    return null;
  }
  const configValues = getConfigValues(getRuntime(pendingId).options);
  const userMessage: TextMessage = { id: crypto.randomUUID(), role: 'user', text, attachments, voiceChat };
  const token = ++createRequest;
  creatingTokens.set(pendingId, token);
  const isCanceled = () => creatingTokens.get(pendingId) !== token;
  const clearCanceled = () => {
    if (pendingId in sessionsStore.runtimes) setMessages(pendingId, []);
  };
  setMessages(pendingId, [userMessage]);
  updateRuntime(pendingId, { creating: true, error: '', authMethods: undefined });

  let created: CreatedSession;
  try {
    await waitForHostSync();
    if (isCanceled()) {
      clearCanceled();
      return null;
    }
    created = await agentApi.createSession({
      agent: pendingSession.agent,
      cwd: pendingSession.cwd,
      configValues,
      panelContext: REMOTE_APP_PANEL_CONTEXT,
    });
    if (typeof created.sessionId !== 'string' || !created.sessionId) {
      throw new Error(i18n.get('error.missingSessionId'));
    }
  } catch (error) {
    if (!isCanceled()) {
      creatingTokens.delete(pendingId);
      setMessages(pendingId, []);
      updateRuntime(pendingId, {
        creating: false,
        ...rpcErrorPatch(error, i18n.get('error.createSessionFailed')),
      });
    }
    onFailed?.();
    return null;
  }

  const sessionId = created.sessionId;
  if (isCanceled()) {
    agentApi.closeSession(pendingSession.agent, sessionId).catch(() => {});
    clearCanceled();
    return null;
  }

  const now = new Date().toISOString();
  const liveSession: DeckSession = {
    agent: pendingSession.agent,
    sessionId,
    cwd: pendingSession.cwd,
    title: created.title || text.slice(0, 30) || attachments[0]?.name,
    updatedAt: typeof created.updatedAt === 'string' && created.updatedAt ? created.updatedAt : now,
  };

  let options: SessionOptions = { modes: created.modes, configOptions: created.configOptions };
  // The daemon subscribed this device on `createSession`; track `(epoch, seq)` before applying config
  // so `current_mode_update` / `config_option_update` broadcasts advance `lastSeq` without triggering a gap resync.
  updateRuntime(sessionId, {
    session: liveSession,
    load: 'loaded',
    subscribed: true,
    epoch: created.epoch,
    lastSeq: created.seq ?? 0,
    steeringSupported: Boolean(created.steeringSupported),
    options,
    running: true,
    unread: false,
    error: '',
    authMethods: undefined,
    suggestion: '',
  });
  recordOptimisticMessage(sessionId, userMessage.id);
  setMessages(sessionId, [userMessage]);

  let configError = '';
  try {
    options = await applyConfigSelection(liveSession, options, configValues);
  } catch (error) {
    configError = error instanceof Error ? error.message : i18n.get('error.switchConfigFailed');
  }
  if (isCanceled()) {
    removeRuntime(sessionId);
    agentApi.closeSession(pendingSession.agent, sessionId).catch(() => {});
    clearCanceled();
    return null;
  }
  creatingTokens.delete(pendingId);
  cacheConfigOptions(liveSession.agent, options, 'create');

  const nextSessions = [liveSession, ...sessionsStore.sessions.filter((s) => s.sessionId !== sessionId)];
  sessionsStore({
    sessions: nextSessions,
    sessionGroups: getSortedSessionGroups(nextSessions, sessionsStore.sessionGroups),
  });
  updateRuntime(sessionId, {
    session: liveSession,
    load: 'loaded',
    options: { ...getRuntime(sessionId).options, ...options },
  });

  if (configError) {
    setMessages(sessionId, [{ ...userMessage, failed: true }]);
    updateRuntime(sessionId, { running: false, error: configError });
    onFailed?.();
  } else {
    startPromptOnSession(liveSession, userMessage, onFailed);
  }
  return liveSession;
};

/** Fork `session` up to and including the agent message `messageId` and list the new session; it loads when opened. */
export const forkSession = async (session: DeckSession, messageId: string): Promise<DeckSession | null> => {
  if (agentdeckStore.connection !== 'connected') {
    Toast.open('error', i18n.get('error.remoteNotConnected'));
    return null;
  }
  let forkedResult: { sessionId: string; title?: string; updatedAt?: string };
  try {
    forkedResult = await agentApi.forkSession({ ...session, messageId });
  } catch (error) {
    showErrorToast(error instanceof Error ? error.message : i18n.get('error.forkSessionFailed'));
    return null;
  }
  const forked: DeckSession = {
    agent: session.agent,
    sessionId: forkedResult.sessionId,
    cwd: session.cwd,
    title: forkedResult.title || (session.title && `${session.title} (fork)`),
    updatedAt: forkedResult.updatedAt || new Date().toISOString(),
  };
  const sessions = [forked, ...sessionsStore.sessions];
  sessionsStore({ sessions, sessionGroups: getSortedSessionGroups(sessions, sessionsStore.sessionGroups) });
  return forked;
};

/** Reloads a gracefully recycled session on demand (after waiting for any in-flight skill sync). */
export const ensureSessionReady = async (sessionId: string): Promise<boolean> => {
  const runtime = getRuntime(sessionId);
  if (runtime.subscribed) return true;
  if (!runtime.needsReload) return false;
  await waitForHostSync();
  await ensureSessionLoaded(sessionId, { force: true });
  const refreshed = getRuntime(sessionId);
  return refreshed.load === 'loaded' && Boolean(refreshed.subscribed);
};

/** A pending selection sets the agent default. A live change belongs to this session only. */
export const changeSessionConfig = async (session: DeckSession, configId: string, value: string) => {
  const { sessionId } = session;
  const runtime = getRuntime(sessionId);
  if (runtime.creating) return false;
  if (!session.pendingCreation) {
    if (agentdeckStore.connection !== 'connected' || runtime.load !== 'loaded') return false;
    if (!runtime.subscribed && !(await ensureSessionReady(sessionId))) return false;
  }
  const options = getRuntime(sessionId).options;
  if (!options) return false;
  const select = getConfigSelects(options).find((item) => item.id === configId);
  if (!select) return false;
  if (select.currentValue === value) return true;
  const next = withConfigValue(options, select, value);
  updateSessionOptions(sessionId, next);
  if (session.pendingCreation) {
    saveConfigDefault(session.agent, configId, value);
    return true;
  }
  try {
    updateSessionOptions(sessionId, await applyRemoteConfig(session, next, select, value));
    persistSessionSnapshot(sessionId);
    return true;
  } catch (error) {
    showErrorToast(error instanceof Error ? error.message : i18n.get('error.switchConfigFailed'));
    const options = getRuntime(sessionId).options;
    // Keep the new selection if another value was chosen in the meantime
    if (options && getConfigSelects(options).find((item) => item.id === configId)?.currentValue === value) {
      updateSessionOptions(sessionId, withConfigValue(options, select, select.currentValue));
    }
    return false;
  }
};

export const sendPrompt = (
  sessionId: string,
  prompt: string,
  attachments: Attachment[] = [],
  onFailed?: () => void,
  voiceChat?: boolean,
) => {
  const text = prompt.trim();
  const session = getSession(sessionId);
  const runtime = getRuntime(sessionId);
  const steering = isTurnRunning(sessionId);
  if (
    (!text && !attachments.length) ||
    !session ||
    session.pendingCreation ||
    agentdeckStore.connection !== 'connected' ||
    runtime.load !== 'loaded' ||
    (!runtime.subscribed && !runtime.needsReload) ||
    (steering && !runtime.steeringSupported)
  ) {
    onFailed?.();
    return false;
  }
  const messages = completeThought(getMessages(sessionId));
  const userMessage: TextMessage = { id: crypto.randomUUID(), role: 'user', text, attachments, voiceChat };
  if (runtime.needsReload) {
    updateRuntime(sessionId, { running: true, error: '', authMethods: undefined, suggestion: '' });
    ensureSessionReady(sessionId)
      .then((ready) => {
        const latest = getSession(sessionId);
        if (!ready || !latest) {
          updateRuntime(sessionId, { running: false });
          onFailed?.();
          return;
        }
        recordOptimisticMessage(sessionId, userMessage.id);
        setMessages(sessionId, [...completeThought(getMessages(sessionId)), userMessage]);
        startPromptOnSession(latest, userMessage, onFailed, false);
      })
      .catch((error) => {
        updateRuntime(sessionId, {
          running: false,
          ...rpcErrorPatch(error, i18n.get('error.sendMessageFailed')),
        });
        onFailed?.();
      });
    return true;
  }
  recordOptimisticMessage(sessionId, userMessage.id);
  setMessages(sessionId, [...messages, userMessage]);
  startPromptOnSession(session, userMessage, onFailed, steering);
  return true;
};

export const cancelTurn = (sessionId: string) => {
  const session = getSession(sessionId);
  if (!session || !isTurnRunning(sessionId)) return;
  settleUserInput(sessionId);
  if (session.pendingCreation) {
    creatingTokens.delete(sessionId);
    updateRuntime(sessionId, { creating: false });
    return;
  }
  cancelTurnPrompt(session).catch((error) => {
    showErrorToast(error instanceof Error ? error.message : i18n.get('error.cancelTaskFailed'));
    updateRuntime(sessionId, { running: false });
    finishSessionTree(sessionId);
  });
};

/** Called only when the daemon reports an unexpected ACP failure (`agent_session_ended`). */
export const endSession = (sessionId: string) => {
  clearSessionTransient(sessionId);
  settleUserInput(sessionId);
  finishSessionTree(sessionId);
  updateRuntime(sessionId, {
    load: 'idle',
    cached: false,
    running: false,
    subscribed: false,
    needsReload: false,
    epoch: undefined,
    lastSeq: undefined,
    error: i18n.get('error.remoteSessionEnded'),
  });
};

/** Called when the daemon gracefully recycles an idle agent runtime (skill toggle or background update). */
export const recycleSession = (sessionId: string) => {
  const runtime = getRuntime(sessionId);
  if (runtime.load !== 'loaded') return;
  updateRuntime(sessionId, {
    subscribed: false,
    needsReload: true,
    epoch: undefined,
    lastSeq: undefined,
  });
};
