import {
  checkPermissions,
  createChannel,
  getToken,
  onNotificationOpened,
  onPushError,
  onTokenRefresh,
  register,
  requestPermissions,
  takeOpenedNotification,
} from '@mantou/tauri-plugin-fcm';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { pushHostKey } from 'src/agent/encryption';
import { updateFcmToken } from 'src/agent/transport';
import { getOpenSessionId, openSession, openTask, selectSession } from 'src/navigation';
import { saveSettings } from 'src/state/app';
import { getSession, refreshSessions } from 'src/state/sessions';
import { agentdeckStore, sessionsStore } from 'src/state/store';

/** `data` of the push sent by the daemon's `push::send`. */
type PushData = { type?: string; host?: string; agent?: string; sessionId?: string; taskId?: string };

type ForegroundFilter = { host: string; sessionId: string };

/** Pushes that open their session: a finished response, or a permission request or question waiting in it. */
const sessionPushTypes = new Set(['response_complete', 'input_request']);

// Invokes the plugin command directly until `@mantou/tauri-plugin-fcm` publishes the JS wrapper.
const setForegroundFilter = (filter: ForegroundFilter | null) =>
  invoke('plugin:fcm|set_foreground_filter', { args: { filter } }).catch(() => {});

let activeFilterToken: symbol | null = null;

/**
 * Suppresses foreground push banners for `(relayId, sessionId)` while the returned cleanup has not run.
 * Token-guarded so switching directly from session A to session B never clears B's filter when A cleans up.
 */
export const suppressSessionPush = (relayId: string, sessionId: string) => {
  if (!isTauri() || !relayId || !sessionId || sessionId.startsWith('pending-')) return () => {};
  const token = Symbol();
  activeFilterToken = token;
  setForegroundFilter({ host: pushHostKey(relayId), sessionId });
  return () => {
    if (activeFilterToken !== token) return;
    activeFilterToken = null;
    setForegroundFilter(null);
  };
};

/**
 * Opens the session of a tapped push. Switches to another known host (from pairing history) or another agent
 * first when needed. The session page waits for the list to have the session before loading it.
 */
const openPushedSession = ({ type, host, agent, sessionId, taskId }: PushData) => {
  const { settings, pairingHistory } = agentdeckStore;
  if (!type || !sessionPushTypes.has(type) || !agent || !sessionId || !host) return;
  const sameHost = Boolean(settings.relayId) && host === pushHostKey(settings.relayId);
  if (!sameHost) {
    const target = pairingHistory.find((item) => item.relayId && pushHostKey(item.relayId) === host);
    if (!target) return;
    saveSettings({ relayId: target.relayId, agent, relayUrl: target.relayUrl ?? '' });
  }
  // A running task's session can't be loaded; its requests are answered on the task page.
  if (type === 'input_request' && taskId) {
    openTask(taskId, sameHost ? undefined : { replace: true, keep: 1 });
    return;
  }
  if (sameHost) {
    if (agent !== settings.agent) {
      saveSettings({ ...settings, agent });
    } else if (!getSession(sessionId) && sessionsStore.sessionsLoaded) {
      // Started elsewhere after the list loaded.
      refreshSessions();
    }
    if (getOpenSessionId() !== sessionId) selectSession(sessionId);
  } else {
    openSession(sessionId, { replace: true, keep: 1 });
  }
};

const openTappedPush = async () => {
  const data = await takeOpenedNotification();
  if (data) openPushedSession(data);
};

export const startPushNotifications = async () => {
  if (!isTauri()) return;

  const syncToken = async () => {
    try {
      let perm = await checkPermissions();
      if (perm === 'prompt' || perm === 'prompt-with-rationale') {
        perm = await requestPermissions();
      }
      if (perm !== 'granted') {
        updateFcmToken(null);
        return;
      }
      await register();
      const { token } = await getToken();
      updateFcmToken(token || null);
    } catch (error) {
      // FCM availability must not block the Relay connection or erase a known token.
      console.error('Failed to register for push notifications:', error);
    }
  };

  try {
    if (activeFilterToken === null) setForegroundFilter(null);
    if (/Android/i.test(navigator.userAgent)) {
      await createChannel({
        id: 'agent_responses',
        name: 'Agent responses',
        importance: 3,
      });
    }

    await onTokenRefresh(({ token }) => updateFcmToken(token));
    await onPushError(({ error }) => {
      console.error('FCM push error:', error);
    });
    // A tap that cold-started the App waits in the plugin until taken.
    await onNotificationOpened(openTappedPush);
    await openTappedPush();

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncToken();
    });
    await syncToken();
  } catch (error) {
    console.error('Failed to initialize push notifications:', error);
  }
};
