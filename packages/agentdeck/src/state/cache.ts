import type { TaskListItem, TaskRun } from 'src/agent/api';
import { LIST_CACHE_KEY } from 'src/config';
import type { DeckSession } from 'src/session/types';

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
