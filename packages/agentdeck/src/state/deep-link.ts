import { Dialog } from '@mantou/tap-ui/elements/dialog';
import { Toast } from '@mantou/tap-ui/elements/toast';
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { type ConnectLink, DEVICE_ID_KEY, LAUNCH_LINK_TAKEN_KEY, parseConnectLink, WEBSITE_URL } from 'src/config';
import { i18n } from 'src/i18n';
import { isAndroidApp, isMobileApp } from 'src/lib/platform';
import { openSettings } from 'src/navigation';
import { importSharedApp, openSavedApp } from 'src/state/saved-apps';
import { agentdeckStore } from 'src/state/store';

/** Id in an `agentdeck://app/<id>` link, which home screen entries open. */
const linkedAppId = (url: string) => /^agentdeck:\/\/app\/([a-z][a-z0-9]*)$/.exec(url)?.[1];

/** Share ID in `https://agentdeck.xianqiao.wang[/<lang>]/a/<id>` or `agentdeck://a/<id>`. */
const sharedAppId = (url: string) =>
  /^(?:https:\/\/agentdeck\.xianqiao\.wang(?:\/[a-z]{2}(?:-[A-Za-z]{2,4})?)?|agentdeck:\/)\/a\/([A-Za-z0-9_-]{6,32})(?:[/?#]|$)/.exec(
    url,
  )?.[1];

const showError = (error: unknown) => Toast.open('error', error instanceof Error ? error.message : String(error));

let pendingConnectLink: ConnectLink | undefined;
let deferredShareChecked = false;

const showLaunchImporting = () => {
  const el = document.createElement('div');
  el.className = 'fixed inset-0 flex flex-col items-center justify-center gap-3 bg-bg text-sm text-describe';
  const spinner = document.createElement('div');
  spinner.className = 'h-6 w-6 animate-spin rounded-full border-2 border-border border-t-primary';
  const label = document.createElement('span');
  label.textContent = i18n.get('app.importing');
  el.append(spinner, label);
  document.body.append(el);
  return () => el.remove();
};

const handleSharedAppLink = async (shareId: string) => {
  Toast.open('info', i18n.get('app.importing'));
  try {
    const saved = await importSharedApp(shareId);
    await openSavedApp(saved.id);
    return true;
  } catch (error) {
    showError(error);
    return false;
  }
};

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
 * Checks once on a fresh mobile install whether the user just tapped Download on a `/a/<id>` share page.
 * Resolves `true` if a shared mini app was confirmed and opened.
 */
export const checkDeferredShareLink = async () => {
  if (!isMobileApp || deferredShareChecked || localStorage.getItem(DEVICE_ID_KEY)) return false;
  deferredShareChecked = true;
  try {
    const os = isAndroidApp ? 'android' : 'ios';
    const screenSize = `${Math.min(screen.width, screen.height)}x${Math.max(screen.width, screen.height)}`;
    const res = await fetch(`${WEBSITE_URL}/api/share-pending?os=${os}&screen=${screenSize}`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return false;
    const { id, name } = (await res.json()) as { id?: unknown; name?: unknown };
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{6,32}$/.test(id)) return false;
    const appName = typeof name === 'string' ? name.trim() : '';
    await Dialog.confirm(appName ? i18n.get('app.deferredOpenNamedDesc', appName) : i18n.get('app.deferredOpenDesc'), {
      header: i18n.get('app.deferredOpenTitle'),
      okText: i18n.get('app.open'),
    });
    return await handleSharedAppLink(id);
  } catch {
    // User dismissed or network/timeout failed; ignore silently.
    return false;
  }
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
  if (id) {
    deferredShareChecked = true;
    try {
      await openSavedApp(id);
      return true;
    } catch (error) {
      // AgentDeck boots instead and shows why.
      setTimeout(() => showError(error));
      return false;
    }
  }
  const shareId = urls.map(sharedAppId).find(Boolean);
  if (shareId) {
    deferredShareChecked = true;
    const hideLoading = showLaunchImporting();
    try {
      const saved = await importSharedApp(shareId);
      await openSavedApp(saved.id);
      return true;
    } catch (error) {
      hideLoading();
      setTimeout(() => showError(error));
      return false;
    }
  }
  pendingConnectLink = urls.map(parseConnectLink).find(Boolean);
  if (pendingConnectLink) deferredShareChecked = true;
  return false;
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
    const shareId = urls.map(sharedAppId).find(Boolean);
    if (shareId) {
      await handleSharedAppLink(shareId);
      return;
    }
    const connect = urls.map(parseConnectLink).find(Boolean);
    if (connect) handleConnectLink(connect);
  });
};
