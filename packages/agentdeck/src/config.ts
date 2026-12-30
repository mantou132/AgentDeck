import type { AvailableCommand } from 'src/agent/api';
import { isPairingId } from 'src/agent/encryption';
import { isMobileApp } from 'src/lib/platform';
import { previewSupported } from 'src/lib/preview';
import type { SessionOptions } from 'src/session/types';

/** Prefixes a root-relative asset path with Rsbuild's `output.assetPrefix` (empty at `/`, `/app` on the website). */
export const assetUrl = (path: string) => `${process.env.ASSET_PREFIX || ''}${path}`;

export type AppSettings = {
  relayId: string;
  agent: string;
  /** Custom relay from a scanned pairing QR code; empty means `RELAY_URL`. */
  relayUrl?: string;
};

// Storage Keys (localStorage / sessionStorage)
export const SETTINGS_KEY = 'agentdeck.settings.v1';
export const DEVICE_ID_KEY = 'agentdeck.device_id.v1';
export const RESET_PENDING_KEY = 'agentdeck.reset_pending.v1';
export const RELAY_GUIDE_SEEN_KEY = 'agentdeck.relay_guide_seen.v1';
export const CONFIG_DEFAULTS_KEY = 'agentdeck.config_defaults.v1';
export const PAIRING_HISTORY_KEY = 'agentdeck.pairing_history.v1';
export const EVENTS_ADDED_KEY = 'agentdeck.events_added.v1';
/** sessionStorage: the link that started the App was handled; AgentDeck reloads each time a saved app exits. */
export const LAUNCH_LINK_TAKEN_KEY = 'agentdeck.launch_link_taken.v1';
export const SKILL_TOGGLES_KEY = 'agentdeck.skill_toggles.v1';
export const LANGUAGE_KEY = 'agentdeck.language.v1';
export const LIST_CACHE_KEY = 'agentdeck.list_cache.v1';

export const langNames = {
  'en-US': 'English',
  'zh-CN': '简体中文',
} as const;

export type AppLanguage = '' | keyof typeof langNames;

// IndexedDB database names are unique within this app's origin.
// Keep all database/store identities here; retain existing names for persisted data.
export const DATABASES = {
  drafts: { name: 'agentdeck-drafts', version: 1, storeName: 'drafts' },
  relay: { name: 'agentdeck-relay', version: 1, storeName: 'relay' },
  sessionCache: { name: 'agentdeck-session-cache', version: 1, storeName: 'sessions' },
  widgetState: { name: 'agentdeck-widget-state', version: 1, storeName: 'widgets' },
} as const;

export const WEBSITE_URL = 'https://agentdeck.xianqiao.wang';
export const RELAY_URL = 'wss://api.xianqiao.wang/agentdeck/ws';
export const FEEDBACK_URL = 'https://github.com/mantou132/AgentDeck/issues/new';
export const PLAYGROUND_RELAY_ID = 'adk1_voILQeta8HZL4_jswphIaVYFBiHOKFeSEMM9OR1l49A';

/** First agentdeckd that applies configValues during session creation. */
export const MIN_DAEMON_VERSION = '1.3.7';

/** Older daemon versions that do not report a version are also considered outdated; prerelease suffixes are ignored in comparison */
export const isDaemonOutdated = (version?: string) => {
  if (!version) return true;
  const parse = (value: string) => value.split('-')[0].split('.').map(Number);
  const current = parse(version);
  const min = parse(MIN_DAEMON_VERSION);
  for (let i = 0; i < min.length; i++) {
    const a = current[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
};

/**
 * Skills in `skills/` this client can use, in settings order; the enabled ones are declared to the host, which mounts
 * them into agent sessions. Workflow skills guide a kind of scheduled-task; display skills teach a block the client renders
 * (e.g. `agentdeck-chart`). Settings lists them as two groups, workflows first; workflows stay off until turned on,
 * as most users never need them.
 */
export const WORKFLOW_SKILLS = ['job', 'travel', 'courseware', 'presentation', ...(previewSupported ? ['app'] : [])];

export const DISPLAY_SKILLS = [
  'widget',
  'chart',
  'map',
  ...(previewSupported ? ['preview'] : []),
  'live-screen',
  'session-suggestions',
  'scheduled-task',
  'tool-auth',
  ...(isMobileApp ? ['calendar-event'] : []),
];

export const SUPPORTED_SKILLS = [...WORKFLOW_SKILLS, ...DISPLAY_SKILLS];

/** Skills offered as quick-start shortcuts in a new session opened in the host's home directory. */
export const HOME_SHORTCUT_SKILLS = ['scheduled-task', 'app', 'presentation', 'courseware', 'job', 'travel'] as const;

/** Skills that only work with another one, e.g. built apps open through `agentdeck-preview`; off with it. */
export const SKILL_REQUIRES: Record<string, string> = { app: 'preview' };

export type AgentInfo = { id: string; name: string };

// https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json
// `free` is the daemon's built-in agent (OpenCode free models), first so it is the default; hosts' custom agents follow it.
// `dsh` is not in the registry; the daemon adds it as a built-in npx agent.
export const defaultAgents: AgentInfo[] = [
  { id: 'free', name: 'Free' },
  { id: 'claude-acp', name: 'Claude Code' },
  { id: 'codex-acp', name: 'Codex' },
  { id: 'antigravity-acp', name: 'Google Antigravity' },
  { id: 'grok-build', name: 'Grok Build' },
  { id: 'github-copilot-cli', name: 'GitHub Copilot' },
  { id: 'dsh', name: 'DeepSeek Harness' },
  { id: 'codebuddy-code', name: 'CodeBuddy Code' },
  { id: 'qwen-code', name: 'Qwen Code' },
  { id: 'kimi-code', name: 'Kimi Code' },
  { id: 'junie', name: 'Junie' },
  { id: 'cursor', name: 'Cursor' },
  { id: 'qoder', name: 'Qoder CLI' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'pi-acp', name: 'Pi' },
];

export const isRelayUrl = (value: string) => {
  try {
    const url = new URL(value);
    return (url.protocol === 'ws:' || url.protocol === 'wss:') && !!url.host;
  } catch {
    return false;
  }
};

export type ConnectLink = {
  relayId: string;
  relayUrl: string;
};

/** Parses `agentdeck://connect?pairingId=...&relayUrl=...` (used by QR scan and deep links). */
export const parseConnectLink = (raw: string): ConnectLink | undefined => {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'agentdeck:') return undefined;
    if (url.hostname && url.hostname !== 'connect') return undefined;
    const pairingId = url.searchParams.get('pairingId')?.trim();
    const relayUrl = url.searchParams.get('relayUrl')?.trim() || '';
    if (!pairingId || (relayUrl && !isRelayUrl(relayUrl))) return undefined;
    return { relayId: pairingId, relayUrl };
  } catch {
    return undefined;
  }
};

/** Cached options and commands per agent. Only explicit draft choices belong in values. */
export type AgentDefaults = SessionOptions & { values?: Record<string, string>; commands?: AvailableCommand[] };

export const readConfigDefaults = (): Record<string, AgentDefaults> => {
  try {
    return JSON.parse(localStorage.getItem(CONFIG_DEFAULTS_KEY) || '{}') ?? {};
  } catch {
    return {};
  }
};

export const readSavedCommands = () =>
  Object.fromEntries(
    Object.entries(readConfigDefaults()).flatMap(([agent, { commands }]) => (commands ? [[agent, commands]] : [])),
  ) as Record<string, AvailableCommand[]>;

/** A pairing whose host handshake succeeded; `hostname` is missing for old daemons. */
export type PairingRecord = {
  relayId: string;
  relayUrl?: string;
  hostname?: string;
  home?: string;
  memoryPath?: string;
  /** From `custom_agents.json` on the host. */
  customAgents?: AgentInfo[];
  /** Agent IDs allowed on the host (`agentdeckd --agents`). */
  allowedAgents?: string[];
  /** Skills the host doesn't offer (`agentdeckd --features`). */
  restrictedFeatures?: string[];
  /** Agent last chosen for this host. */
  agent?: string;
};

/** Most recently connected first. */
export const readPairingHistory = (): PairingRecord[] => {
  try {
    const value = JSON.parse(localStorage.getItem(PAIRING_HISTORY_KEY) || '[]');
    return Array.isArray(value)
      ? value.filter((item) => typeof item?.relayId === 'string' && isPairingId(item.relayId))
      : [];
  } catch {
    return [];
  }
};

/** Skills the user switched in settings; for the others workflows are off and display skills on. */
export const readSkillToggles = (): Record<string, boolean> => {
  try {
    const value = JSON.parse(localStorage.getItem(SKILL_TOGGLES_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
};

export const readLanguage = (): AppLanguage => {
  try {
    const value = localStorage.getItem(LANGUAGE_KEY);
    return value && Object.hasOwn(langNames, value) ? (value as AppLanguage) : '';
  } catch {
    return '';
  }
};

export const readSettings = (): AppSettings => {
  try {
    const value = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null') as Partial<AppSettings> | null;
    const relayId = typeof value?.relayId === 'string' && isPairingId(value.relayId) ? value.relayId : '';
    return {
      relayId,
      agent: typeof value?.agent === 'string' && value.agent ? value.agent : defaultAgents[0].id,
      relayUrl: typeof value?.relayUrl === 'string' && isRelayUrl(value.relayUrl) ? value.relayUrl : '',
    };
  } catch {
    return { relayId: '', agent: defaultAgents[0].id, relayUrl: '' };
  }
};
