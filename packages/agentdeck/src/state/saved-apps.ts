import { arrayBufferToBase64 } from '@mantou/tap-ui/lib/encode';
import { createBitmapFromSvg } from '@mantou/tap-ui/lib/image';
import { invoke } from '@tauri-apps/api/core';
import { agentApi } from 'src/agent/transport';
import { protocolUrl } from 'src/lib/js-protocol';
import { getBaseName, getDirName } from 'src/lib/path';
import { isMobileApp } from 'src/lib/platform';
import { saveSettings } from 'src/state/app';
import { createPendingSession } from 'src/state/sessions';
import { agentdeckStore } from 'src/state/store';

// Apps built with the host's `app` skill, saved on the phone by `crates/agentdeck/src/saved_apps.rs`.

/** `agentdeck.json` next to the built `index.html`. */
export type AppManifest = { id: string; name: string; description?: string };

/** Where a saved app was built, used to open a new session in its project directory for further edits. */
export type SavedAppSource = { relayId: string; agent: string; cwd: string };

export type SavedApp = AppManifest & { source?: SavedAppSource };

export const savedAppsStore = createStore({ apps: [] as SavedApp[] });

const APP_SCHEME = 'agentdeck-app';
/** Next to the app's files, under the path AgentDeck reserves (`/__agentdeck/exit` leaves the app). */
const SAVED_ICON_PATH = '__agentdeck/icon.png';
const SAVED_SOURCE_PATH = '__agentdeck/source.json';

/** The saved copy's own `icon.svg`. */
export const savedAppIconUrl = (id: string) => protocolUrl(APP_SCHEME, id, '/icon.svg');

export const loadSavedApps = async () => {
  savedAppsStore({ apps: await invoke<SavedApp[]>('saved_app_list') });
};

const readHostFile = async (path: string) =>
  new Uint8Array(await new Blob(await agentApi.readWholeRawFile(path)).arrayBuffer());

/** `agentdeck.json` of the build that `entry` (its `index.html`) belongs to. */
export const readAppManifest = async (entry: string): Promise<AppManifest> =>
  JSON.parse(new TextDecoder().decode(await readHostFile(`${getDirName(entry)}/agentdeck.json`)));

/** Files under a host directory, recursively. */
const listFiles = async (dir: string): Promise<string[]> => {
  const { entries } = await agentApi.browseFiles(dir, { limit: 500 });
  const files = await Promise.all(entries.map((entry) => (entry.isDirectory ? listFiles(entry.path) : [entry.path])));
  return files.flat();
};

/** Home screen entries can't draw SVG, so `icon.svg` is saved as a 512 px PNG too. */
const rasterizeIcon = async (svg: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await (await createBitmapFromSvg(new TextDecoder().decode(svg))).arrayBuffer());

const appProjectDir = (dir: string) => (getBaseName(dir) === 'dist' ? getDirName(dir) : dir);

const currentAppSource = (dir: string, agent?: string): SavedAppSource | undefined => {
  const { relayId, agent: defaultAgent } = agentdeckStore.settings;
  const cwd = appProjectDir(dir);
  if (!relayId || !cwd) return;
  return { relayId, agent: agent || defaultAgent, cwd };
};

/** Copies the build that `entry` belongs to onto the phone, replacing an earlier copy. */
export const saveApp = async (entry: string, agent?: string) => {
  const dir = getDirName(entry);
  const manifest = await readAppManifest(entry);
  const { id } = manifest;
  const source = currentAppSource(dir, agent);
  const write = (path: string, data: Uint8Array<ArrayBuffer>) =>
    invoke('saved_app_write', { id, path, data: arrayBufferToBase64(data.buffer) });
  await invoke('saved_app_begin', { id });
  try {
    for (const file of await listFiles(dir)) {
      const path = file.slice(dir.length + 1).replaceAll('\\', '/');
      const data = await readHostFile(file);
      await write(path, data);
      if (path === 'icon.svg') await write(SAVED_ICON_PATH, await rasterizeIcon(data));
    }
    if (source) {
      await write(SAVED_SOURCE_PATH, new TextEncoder().encode(JSON.stringify(source)));
    }
    await invoke('saved_app_commit', { id });
  } catch (error) {
    // Reports the save's own error, not a failed cleanup.
    await invoke('saved_app_discard', { id }).catch((cleanup) =>
      console.warn('Discarding staged app failed:', cleanup),
    );
    throw error;
  }
  await loadSavedApps();
  return manifest;
};

export const canEditSavedApp = (app: SavedApp): app is SavedApp & { source: SavedAppSource } =>
  !!app.source && agentdeckStore.pairingHistory.some((item) => item.relayId === app.source?.relayId);

/** Switches to the app's host if needed and creates a pending session in its project directory. */
export const createSavedAppEditSession = ({ relayId, agent, cwd }: SavedAppSource) => {
  const pairing = agentdeckStore.pairingHistory.find((item) => item.relayId === relayId);
  if (!pairing) return;
  const targetAgent = agent || pairing.agent || agentdeckStore.settings.agent;
  if (relayId !== agentdeckStore.settings.relayId) {
    saveSettings({ relayId, agent: targetAgent, relayUrl: pairing.relayUrl ?? '' });
  }
  return createPendingSession({ agent: targetAgent, cwd }).sessionId;
};

export const removeSavedApp = async (id: string) => {
  await invoke('saved_app_remove', { id });
  await loadSavedApps();
};

/** Asks the Android launcher to pin a shortcut opening the app. */
export const pinSavedApp = ({ id, name }: AppManifest) => invoke('saved_app_pin', { id, name });

/** Leaves AgentDeck for the saved app, which takes over the window until it exits. */
export const openSavedApp = (id: string) => invoke('saved_app_open', { id });

export const startSavedApps = async () => {
  if (!isMobileApp) return;
  await loadSavedApps();
};
