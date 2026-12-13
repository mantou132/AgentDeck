import type { TaskListItem, TaskRun } from 'src/agent/api';
import { DATABASES, LIST_CACHE_KEY } from 'src/config';
import { createDatabaseStore } from 'src/lib/database';
import type { ChatMessage, DeckSession, SessionOptions, Subagent } from 'src/session/types';

export type CachedSessionSnapshot = {
  messages: ChatMessage[];
  subagents?: Record<string, Subagent>;
  subagentMessages?: Record<string, ChatMessage[]>;
  options?: SessionOptions;
  epoch?: string;
  lastSeq?: number;
};

type CachedSessionRecord = CachedSessionSnapshot & {
  key: string;
  relayId: string;
  agent: string;
  sessionId: string;
  cachedAt: number;
};

const MAX_CACHED_SESSIONS = 30;
const sessionCacheStore = createDatabaseStore<CachedSessionRecord>(DATABASES.sessionCache);

const sessionCacheKey = (relayId: string, agent: string, sessionId: string) => `${relayId}\0${agent}\0${sessionId}`;

export const readCachedSession = async (
  relayId: string,
  agent: string,
  sessionId: string,
): Promise<CachedSessionSnapshot | undefined> => {
  if (!relayId || !agent || !sessionId) return undefined;
  const record = await sessionCacheStore.get(sessionCacheKey(relayId, agent, sessionId));
  if (!record || !Array.isArray(record.messages)) return undefined;
  return {
    messages: record.messages,
    subagents: record.subagents,
    subagentMessages: record.subagentMessages,
    options: record.options,
    epoch: record.epoch,
    lastSeq: record.lastSeq,
  };
};

let lastCachedAt = 0;

export const writeCachedSession = async (
  relayId: string,
  agent: string,
  sessionId: string,
  snapshot: CachedSessionSnapshot,
) => {
  if (!relayId || !agent || !sessionId) return;
  const key = sessionCacheKey(relayId, agent, sessionId);
  const cachedAt = Math.max(Date.now(), lastCachedAt + 1);
  lastCachedAt = cachedAt;
  await sessionCacheStore.set(key, { ...snapshot, key, relayId, agent, sessionId, cachedAt });
  const all = await sessionCacheStore.getAll();
  if (all.length <= MAX_CACHED_SESSIONS) return;
  const expired = all
    .sort((a, b) => b.cachedAt - a.cachedAt)
    .slice(MAX_CACHED_SESSIONS)
    .map((record) => record.key);
  await sessionCacheStore.deleteMany(expired);
};

export const removeCachedSession = async (relayId: string, agent: string, sessionId: string) => {
  if (!relayId || !agent || !sessionId) return;
  await sessionCacheStore.delete(sessionCacheKey(relayId, agent, sessionId));
};

export const removeHostSessionCache = async (relayId: string) => {
  if (!relayId) return;
  const all = await sessionCacheStore.getAll();
  await sessionCacheStore.deleteMany(all.filter((record) => record.relayId === relayId).map((record) => record.key));
};

export const clearSessionCache = async () => {
  await sessionCacheStore.clear();
};

type HostCache = {
  sessions?: Record<string, DeckSession[]>;
  tasks?: TaskListItem[];
  taskRuns?: Record<string, TaskRun[]>;
};

type ListCache = Record<string, HostCache>;

const readAll = (): ListCache => {
  try {
    const value = JSON.parse(localStorage.getItem(LIST_CACHE_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as ListCache) : {};
  } catch {
    return {};
  }
};

const updateHost = (relayId: string, updater: (host: HostCache) => HostCache) => {
  if (!relayId) return;
  try {
    const all = readAll();
    all[relayId] = updater(all[relayId] ?? {});
    localStorage.setItem(LIST_CACHE_KEY, JSON.stringify(all));
  } catch {}
};

export const readCachedSessions = (relayId: string, agent: string): DeckSession[] => {
  if (!relayId || !agent) return [];
  const list = readAll()[relayId]?.sessions?.[agent];
  return Array.isArray(list) ? list : [];
};

export const writeCachedSessions = (relayId: string, agent: string, sessions: DeckSession[]) => {
  if (!relayId || !agent) return;
  const persisted = sessions.filter((session) => !session.pendingCreation);
  updateHost(relayId, (host) => ({ ...host, sessions: { ...host.sessions, [agent]: persisted } }));
};

export const readCachedTasks = (relayId: string): TaskListItem[] => {
  if (!relayId) return [];
  const list = readAll()[relayId]?.tasks;
  // Clear transient running state until the daemon confirms live status.
  return Array.isArray(list) ? list.map((task) => ({ ...task, running: false, runningSessionId: undefined })) : [];
};

export const writeCachedTasks = (relayId: string, tasks: TaskListItem[]) =>
  updateHost(relayId, (host) => ({ ...host, tasks }));

export const readCachedTaskRuns = (relayId: string): Record<string, TaskRun[]> => {
  if (!relayId) return {};
  const runs = readAll()[relayId]?.taskRuns;
  return runs && typeof runs === 'object' && !Array.isArray(runs) ? runs : {};
};

export const writeCachedTaskRuns = (relayId: string, taskRuns: Record<string, TaskRun[]>) =>
  updateHost(relayId, (host) => ({ ...host, taskRuns }));

export const removeHostListCache = (relayId: string) => {
  if (!relayId) return;
  try {
    const all = readAll();
    if (!(relayId in all)) return;
    delete all[relayId];
    localStorage.setItem(LIST_CACHE_KEY, JSON.stringify(all));
  } catch {}
};

export const clearListCache = () => {
  try {
    localStorage.removeItem(LIST_CACHE_KEY);
  } catch {}
};
