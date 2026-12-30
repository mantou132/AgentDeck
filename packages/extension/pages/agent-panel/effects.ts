import { addListener } from '@mantou/gem/lib/utils';
import { isPairingId } from 'agentdeck/agent/encryption';
import { addTransportMessageHandler, agentApi, startTransport } from 'agentdeck/agent/transport';
import { DEFAULT_STORAGE_KEY } from 'relay-client-ts';
import { observeAgentPanelState, readAgentPanelState } from '../../shared/agent-session-store';
import { getExtensionDeviceId } from '../../shared/agent-storage';
import type { SessionController } from './session-controller';
import type { TurnController } from './turn-controller';
import type { PanelStore } from './types';

export async function startExtensionTransport(relayId: string, relayUrl = '') {
  // The Relay store moved to IndexedDB (shared with the App); drop the old chrome.storage copy.
  chrome.storage.local.remove(DEFAULT_STORAGE_KEY).catch(console.error);
  startTransport(relayId, {
    deviceId: await getExtensionDeviceId(),
    ackHead: true,
    relayUrl: relayUrl || undefined,
  });
}

/** Load the data required before the panel leaves its initial full-page loader. */
export function mountBootstrap(state: PanelStore) {
  let active = true;
  const update: PanelStore = ((patch) => active && state(patch)) as PanelStore;

  (async () => {
    try {
      const stored = await readAgentPanelState();
      update({
        sessions: stored.sessions,
        defaults: stored.defaults,
        relayId: stored.relayId,
        relayUrl: stored.relayUrl,
      });
      if (stored.relayId && isPairingId(stored.relayId)) {
        await startExtensionTransport(stored.relayId, stored.relayUrl);
      } else {
        update({ settingsOpen: true });
      }
    } catch (e) {
      update({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      update({ booting: false });
    }
  })();

  return () => {
    active = false;
  };
}

export function mountStoredState(state: PanelStore) {
  return observeAgentPanelState(({ sessions, defaults, relayId, relayUrl }) => {
    const paired = (relayId !== state.relayId || relayUrl !== state.relayUrl) && isPairingId(relayId);
    state({ sessions, defaults, relayId, relayUrl });
    if (paired) {
      state({ settingsOpen: false, error: '' });
      void startExtensionTransport(relayId, relayUrl);
    }
  });
}

export function mountCompactMode(state: PanelStore) {
  const mediaQuery = matchMedia('(width <= 1280px)');
  state({ compact: mediaQuery.matches });
  return addListener(mediaQuery, 'change', () => state({ compact: mediaQuery.matches }));
}

type MountAgentApiOptions = {
  sessions: SessionController;
  turns: TurnController;
  state: PanelStore;
};

export function mountAgentApi({ sessions, turns, state }: MountAgentApiOptions) {
  agentApi.setUserInputHandler(turns.handleUserInput);
  agentApi.setUserInputResolvedHandler(turns.handleUserInputResolved);
  agentApi.setSessionEventHandler(sessions.handleSessionEvent);
  agentApi.setSessionStateHandler(sessions.handleSessionState);
  agentApi.setSessionEndedHandler(sessions.handleSessionEnded);

  const unsubscribeTransport = addTransportMessageHandler((message) => {
    if (message.type === 'delivery_error') {
      state({ error: message.error });
    } else if (message.type === 'connection') {
      const { connection, error, home } = message;
      if (connection === 'connected') {
        sessions.resyncCurrentSession();
        state({ error: message.upgradeWarning ?? '', ...(home && { home }) });
      } else {
        sessions.markAllUnsubscribed();
        if (error && ['unavailable', 'disconnected', 'preempted'].includes(connection)) {
          state({ error });
        }
      }
    }
  });

  return () => {
    unsubscribeTransport();
    agentApi.setUserInputHandler(null);
    agentApi.setUserInputResolvedHandler(null);
    agentApi.setSessionEventHandler(null);
    agentApi.setSessionStateHandler(null);
    agentApi.setSessionEndedHandler(null);
  };
}
