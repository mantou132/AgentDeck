import { connect } from '@mantou/gem';
import { Toast } from '@mantou/tap-ui/elements/toast';
import type { AgentStatus, AuthMethodInfo, PermissionRequest } from 'src/agent/api';
import type { ConnectionState } from 'src/agent/transport';
import {
  type ConnectLink,
  defaultAgents,
  readLanguage,
  readPairingHistory,
  readSavedCommands,
  readSettings,
  readSkillToggles,
  SKILL_REQUIRES,
  WORKFLOW_SKILLS,
} from 'src/config';
import type { Elicitation } from 'src/session/elicitation';
import { getSortedSessionGroups, type SessionGroup } from 'src/session/groups';
import type { ChatMessage, DeckSession, SessionOptions, Subagent } from 'src/session/types';
import { readCachedSessions, writeCachedSessions } from 'src/state/cache';

const initialSettings = readSettings();
const initialSessions = readCachedSessions(initialSettings.relayId, initialSettings.agent);

/** Settings and connection; changes rarely. */
export const agentdeckStore = createStore({
  settings: initialSettings,
  pairingHistory: readPairingHistory(),
  /** Skills switched in settings; enabled ones (`isSkillEnabled`) are declared to the host. */
  skillToggles: readSkillToggles(),
  language: readLanguage(),
  connection: (initialSettings.relayId ? 'connecting' : 'disconnected') as ConnectionState,
  connectionError: '',
  /** Daemon version of the connected host; old hosts omit it. */
  hostVersion: '',
  /** Whether the connected host has this client's skill bundle installed. */
  skillsReady: false,
  /** Latest slash commands of each agent, also saved with its config defaults. */
  commandsByAgent: readSavedCommands(),
  /** Pending `agentdeck://connect` deep link waiting to be prefilled in Settings. */
  pendingConnect: undefined as ConnectLink | undefined,
});

export type LoadStatus = 'idle' | 'loading' | 'loaded' | 'failed';

/** Everything the App holds about one session besides its messages; removing a session drops the whole entry. */
export type SessionRuntime = {
  /** Session held locally: pending creation, created or running on the host, so it is known before the remote list has it. */
  session?: DeckSession;
  load: LoadStatus;
  /** Hydrated from local IndexedDB cache; messages can render while the remote `openSession` syncs. */
  cached?: boolean;
  loadToken?: number;
  /** Daemon reports a turn is currently running in this session. */
  running?: boolean;
  /** Whether the agent supports native mid-turn `_session/steering`. */
  steeringSupported?: boolean;
  /** Pending session creation is in flight (before a remote session id exists). */
  creating?: boolean;
  /** Whether this client is currently subscribed to live `agent_session_event` frames for this session. */
  subscribed?: boolean;
  /** Daemon gracefully recycled the agent runtime while this session was idle; reload lazily on next action. */
  needsReload?: boolean;
  /** Actor epoch reported by the daemon, used for incremental `openSession` sync. */
  epoch?: string;
  /** Highest `seq` applied within `epoch`. */
  lastSeq?: number;
  unread?: boolean;
  deleting?: boolean;
  error?: string;
  /** Present when the last session error was `auth_required`; holds advertised `authMethods`. */
  authMethods?: AuthMethodInfo[];
  options?: SessionOptions;
  permission?: PermissionRequest;
  /** Form elicitations of this session's turns, kept read-only once answered; memory only. */
  elicitations?: Elicitation[];
  /** Agent-predicted next prompt, shown as the composer placeholder until the next turn. */
  suggestion?: string;
  /** Subagent sessions (nested ones too) by session id; their messages are kept under those ids. */
  subagents?: Record<string, Subagent>;
};

/** Session list and per-session runtime state; changes at turn and load boundaries, not with streamed content. */
export const sessionsStore = createStore({
  sessions: initialSessions,
  sessionGroups: getSortedSessionGroups(initialSessions, []) as SessionGroup[],
  sessionsLoading: false,
  sessionsLoaded: false,
  sessionsError: '',
  /** Whether the current agent supports client skill toggles (per-session, process-level auto-restart, or watched mount). */
  sessionSkillsSupported: false,
  /** Whether the current agent supports session forking via ACP `session/fork`. */
  sessionForkSupported: false,
  /** Present when `listSessions` failed with `auth_required`; holds advertised `authMethods`. */
  sessionsAuthMethods: undefined as AuthMethodInfo[] | undefined,
  /** Agents the host is installing or starting for a session call. */
  agentStatus: {} as Record<string, AgentStatus>,
  runtimes: {} as Record<string, SessionRuntime>,
});

/** Messages change with every streamed chunk, so only elements that show them connect to this store. */
export const messagesStore = createStore({
  bySession: {} as Record<string, ChatMessage[]>,
});

const getPairing = (relayId: string) => agentdeckStore.pairingHistory.find((item) => item.relayId === relayId);

/** Automatic reconnection in progress; errors raised meanwhile are cleared once connected. */
export const isConnecting = () => ['connecting', 'reconnecting', 'attaching'].includes(agentdeckStore.connection);

/** Resolves once automatic reconnection ends (connected or failed), or after `timeoutMs`. */
export const waitForReconnect = (timeoutMs = 20_000) =>
  new Promise<void>((resolve) => {
    if (!isConnecting()) return resolve();
    const done = () => {
      clearTimeout(timer);
      disconnect();
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    const disconnect = connect(agentdeckStore, () => !isConnecting() && done());
  });

/** Suppresses transient error toasts while the app is backgrounded or automatically reconnecting. */
export const showErrorToast = (message: string) => {
  if (isConnecting() || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
  Toast.open('error', message);
};

/** Home directory of the current host, remembered from its last handshake. */
export const hostHome = () => getPairing(agentdeckStore.settings.relayId)?.home;

/** Global shared memory file path of the current host, remembered from its last handshake. */
export const hostMemoryPath = () => getPairing(agentdeckStore.settings.relayId)?.memoryPath;

/** `free`, the host's custom agents remembered from its last handshake, then the other built-in agents (filtered by `--agents` when set). */
export const hostAgents = (relayId = agentdeckStore.settings.relayId) => {
  const pairing = getPairing(relayId);
  const custom = pairing?.customAgents ?? [];
  const [free, ...popular] = defaultAgents;
  const all = [free, ...custom, ...popular.filter((agent) => !custom.some(({ id }) => id === agent.id))];
  const allowed = pairing?.allowedAgents;
  if (!allowed) return all;
  const byId = new Map(all.map((agent) => [agent.id, agent]));
  return allowed.map((id) => byId.get(id) ?? { id, name: id });
};

/** The current host doesn't offer it (`agentdeckd --features`), or a skill it requires, as remembered from its last handshake. */
export const isSkillRestricted = (skill: string): boolean => {
  if (getPairing(agentdeckStore.settings.relayId)?.restrictedFeatures?.includes(skill)) return true;
  const required = SKILL_REQUIRES[skill];
  return Boolean(required && isSkillRestricted(required));
};

/** Turned on (in settings, else by default), and so is the skill it requires. */
export const isSkillEnabled = (skill: string): boolean => {
  const required = SKILL_REQUIRES[skill];
  const enabled = agentdeckStore.skillToggles[skill] ?? !WORKFLOW_SKILLS.includes(skill);
  return enabled && (!required || isSkillEnabled(required));
};

const idleRuntime: SessionRuntime = { load: 'idle' };

export const getRuntime = (sessionId: string): SessionRuntime => sessionsStore.runtimes[sessionId] ?? idleRuntime;

export const updateRuntime = (sessionId: string, patch: Partial<SessionRuntime>) => {
  const nextPatch = patch.running ? { ...patch, unread: false } : patch;
  sessionsStore({ runtimes: { ...sessionsStore.runtimes, [sessionId]: { ...getRuntime(sessionId), ...nextPatch } } });
};

export const isTurnRunning = (sessionId: string) => {
  const runtime = getRuntime(sessionId);
  return Boolean(runtime.running || runtime.creating);
};

export const runningSessionIds = () =>
  Object.entries(sessionsStore.runtimes)
    .filter(([, runtime]) => runtime.running || runtime.creating)
    .map(([sessionId]) => sessionId);

export const getMessages = (sessionId: string): ChatMessage[] => messagesStore.bySession[sessionId] ?? [];

export const setMessages = (sessionId: string, messages: ChatMessage[]) =>
  messagesStore({ bySession: { ...messagesStore.bySession, [sessionId]: messages } });

/** The session id followed by its known subagent session ids. */
export const sessionTreeIds = (sessionId: string) => [sessionId, ...Object.keys(getRuntime(sessionId).subagents ?? {})];

/** Drops everything the App holds about the session, its subagents' messages included. */
export const removeRuntime = (sessionId: string) => {
  const ids = sessionTreeIds(sessionId);
  const { [sessionId]: _, ...runtimes } = sessionsStore.runtimes;
  const bySession = { ...messagesStore.bySession };
  for (const id of ids) delete bySession[id];
  sessionsStore({ runtimes });
  messagesStore({ bySession });
};

export const patchSession = (sessionId: string, patch: Partial<DeckSession>) => {
  let matched = false;
  const sessions = sessionsStore.sessions.map((session) => {
    if (session.sessionId !== sessionId) return session;
    matched = true;
    return { ...session, ...patch };
  });
  if (matched) {
    sessionsStore({ sessions, sessionGroups: getSortedSessionGroups(sessions, sessionsStore.sessionGroups) });
    writeCachedSessions(agentdeckStore.settings.relayId, agentdeckStore.settings.agent, sessions);
  }
  const local = getRuntime(sessionId).session;
  if (local) updateRuntime(sessionId, { session: { ...local, ...patch } });
};

export const updateSessionOptions = (sessionId: string, patch: Partial<SessionOptions>) =>
  updateRuntime(sessionId, { options: { ...getRuntime(sessionId).options, ...patch } });
