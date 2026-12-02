import { Toast } from '@mantou/tap-ui/elements/toast';
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { type ConnectLink, LAUNCH_LINK_TAKEN_KEY, parseConnectLink } from 'src/config';
import { isMobileApp } from 'src/lib/platform';
import { openSettings } from 'src/navigation';
import { openSavedApp } from 'src/state/saved-apps';
import { agentdeckStore } from 'src/state/store';

/** Id in an `agentdeck://app/<id>` link, which home screen entries open. */
const linkedAppId = (url: string) => /^agentdeck:\/\/app\/([a-z][a-z0-9]*)$/.exec(url)?.[1];

const showError = (error: unknown) => Toast.open('error', error instanceof Error ? error.message : String(error));

let pendingConnectLink: ConnectLink | undefined;

const handleConnectLink = (link: ConnectLink) => {
  agentdeckStore({ pendingConnect: link });
  // When no host is paired yet, the root page is already Settings and consumes `pendingConnect` directly.
  if (!agentdeckStore.settings.relayId) return;
  requestAnimationFrame(() => {
    // If Settings was already mounted and consumed it, don't push a second one.
    if (agentdeckStore.pendingConnect) openSettings();
  });
};

/**
 * Handles the link that started the App before AgentDeck renders, so opening a saved app doesn't flash AgentDeck in
 * between. The link stays current in the plugin for the whole launch, and AgentDeck reloads each time a saved app
 * exits, so it is taken once per launch. Resolves whether a saved app is opening.
 */
export const handleLaunchLink = async () => {
  if (!isMobileApp || sessionStorage.getItem(LAUNCH_LINK_TAKEN_KEY)) return false;
  sessionStorage.setItem(LAUNCH_LINK_TAKEN_KEY, '1');
  const urls = (await getCurrent()) ?? [];
  const id = urls.map(linkedAppId).find(Boolean);
  if (!id) {
    pendingConnectLink = urls.map(parseConnectLink).find(Boolean);
    return false;
  }
  try {
    await openSavedApp(id);
    return true;
  } catch (error) {
    // AgentDeck boots instead and shows why.
    setTimeout(() => showError(error));
    return false;
  }
};

/** Dispatches `agentdeck://` links while AgentDeck shows; while a saved app shows, Rust handles them. */
export const startDeepLinks = async () => {
  if (!isMobileApp) return;
  if (pendingConnectLink) {
    const link = pendingConnectLink;
    pendingConnectLink = undefined;
    handleConnectLink(link);
  }
  await onOpenUrl(async (urls) => {
    const id = urls.map(linkedAppId).find(Boolean);
    if (id) {
      try {
        await openSavedApp(id);
      } catch (error) {
        showError(error);
      }
      return;
    }
    const connect = urls.map(parseConnectLink).find(Boolean);
    if (connect) handleConnectLink(connect);
  });
};
