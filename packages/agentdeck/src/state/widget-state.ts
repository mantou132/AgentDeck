import { debounce } from '@mantou/tap-ui/lib/timer';
import { DATABASES } from 'src/config';
import { createDatabaseStore } from 'src/lib/database';

export type WidgetStateMap = Record<string, Record<string, unknown>>;

type SessionWidgetRecord = {
  key: string;
  widgets: WidgetStateMap;
  updatedAt: number;
};

const MAX_WIDGET_SESSIONS = 100;
const SAVE_DEBOUNCE_MS = 200;
const widgetStateStore = createDatabaseStore<SessionWidgetRecord>(DATABASES.widgetState);

const memoryCache = new Map<string, WidgetStateMap>();
const pendingLoads = new Map<string, Promise<WidgetStateMap>>();
const persistedKeys = new Set<string>();
const dirtyKeys = new Set<string>();
let lastUpdatedAt = 0;

const persistSession = async (sessionKey: string) => {
  const widgets = memoryCache.get(sessionKey);
  if (!widgets) return;
  const isNewSession = !persistedKeys.has(sessionKey);
  const updatedAt = Math.max(Date.now(), lastUpdatedAt + 1);
  lastUpdatedAt = updatedAt;
  await widgetStateStore.set(sessionKey, { key: sessionKey, widgets, updatedAt });
  persistedKeys.add(sessionKey);
  if (!isNewSession) return;
  const all = await widgetStateStore.getAll();
  if (all.length <= MAX_WIDGET_SESSIONS) return;
  const expired = all
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(MAX_WIDGET_SESSIONS)
    .map((record) => record.key);
  for (const key of expired) {
    memoryCache.delete(key);
    persistedKeys.delete(key);
    dirtyKeys.delete(key);
  }
  await widgetStateStore.deleteMany(expired);
};

/** Flush any pending debounced IndexedDB writes immediately. */
export const flushWidgetStates = async (): Promise<void> => {
  const keys = [...dirtyKeys];
  dirtyKeys.clear();
  await Promise.all(keys.map((key) => persistSession(key).catch(console.error)));
};

const scheduleFlush = debounce(flushWidgetStates, SAVE_DEBOUNCE_MS);

/** Load persisted widget states for a session into memory (coalesced per session). */
export const loadSessionWidgetStates = (sessionKey: string): Promise<WidgetStateMap> => {
  if (!sessionKey) return Promise.resolve({});
  const cached = memoryCache.get(sessionKey);
  if (cached) return Promise.resolve(cached);
  const inflight = pendingLoads.get(sessionKey);
  if (inflight) return inflight;

  const task = widgetStateStore
    .get(sessionKey)
    .then((record) => {
      if (record) persistedKeys.add(sessionKey);
      const fromDb = record?.widgets && typeof record.widgets === 'object' ? record.widgets : {};
      const inMemory = memoryCache.get(sessionKey) ?? {};
      const merged: WidgetStateMap = { ...fromDb };
      for (const [widgetKey, state] of Object.entries(inMemory)) {
        merged[widgetKey] = { ...merged[widgetKey], ...state };
      }
      memoryCache.set(sessionKey, merged);
      return merged;
    })
    .catch(() => memoryCache.get(sessionKey) ?? {})
    .finally(() => {
      pendingLoads.delete(sessionKey);
    });

  pendingLoads.set(sessionKey, task);
  return task;
};

/** Synchronous lookup for an already-loaded widget state. */
export const getCachedWidgetState = (sessionKey: string, widgetKey: string): Record<string, unknown> | undefined =>
  memoryCache.get(sessionKey)?.[widgetKey];

/** Update a widget's state in memory immediately and debounce the IndexedDB write. */
export const saveWidgetState = (sessionKey: string, widgetKey: string, state: Record<string, unknown>): void => {
  if (!sessionKey || !widgetKey) return;
  const current = memoryCache.get(sessionKey) ?? {};
  memoryCache.set(sessionKey, { ...current, [widgetKey]: { ...state } });
  dirtyKeys.add(sessionKey);
  scheduleFlush().catch(console.error);
};

export const removeSessionWidgetStates = async (sessionKey: string): Promise<void> => {
  if (!sessionKey) return;
  dirtyKeys.delete(sessionKey);
  memoryCache.delete(sessionKey);
  persistedKeys.delete(sessionKey);
  await widgetStateStore.delete(sessionKey);
};

export const clearWidgetStates = async (): Promise<void> => {
  dirtyKeys.clear();
  memoryCache.clear();
  persistedKeys.clear();
  await widgetStateStore.clear();
};
