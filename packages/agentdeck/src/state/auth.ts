import { ActionSheet } from '@mantou/tap-ui/elements/action-sheet';
import { Stack } from '@mantou/tap-ui/elements/stack';
import { Toast } from '@mantou/tap-ui/elements/toast';
import type { AuthMethodInfo, AuthStateUpdate } from 'src/agent/api';
import { agentApi } from 'src/agent/transport';
import { i18n } from 'src/i18n';
import { getOpenSessionId, openScreen } from 'src/navigation';
import {
  type CloseHandle,
  openCommandFallbackSheet,
  openDeviceCodeSheet,
  openExternalUrl,
  openSecretInputSheet,
} from 'src/state/remote-auth';
import { getSession, handleAgentLoggedIn } from 'src/state/sessions';
import { agentdeckStore, hostAgents, isConnecting, showErrorToast } from 'src/state/store';

const DEFAULT_RESUME_PROMPT = 'Authorization completed. Continue with the previous task.';

export type ToolAuthRequest = {
  title: string;
  command: string[];
  cwd?: string;
  resume?: string;
};

type ActiveAuth = {
  id: string;
  title: string;
  target?: string;
  closeSheet?: CloseHandle;
};

let activeAuth: ActiveAuth | undefined;
let closePendingToast: CloseHandle | undefined;

const agentDisplayName = (agent: string) => hostAgents().find((item) => item.id === agent)?.name || agent;

const closeActiveUi = (popScreen = true) => {
  closePendingToast?.();
  closePendingToast = undefined;
  const current = activeAuth;
  activeAuth = undefined;
  current?.closeSheet?.();
  if (popScreen && current?.target) {
    Stack.instance?.pop();
  }
};

const beginAuth = (id: string, title: string) => {
  const prev = activeAuth;
  closeActiveUi(false);
  if (prev && prev.id !== id) {
    agentApi.cancelAuth(prev.id).catch(() => {});
  }
  activeAuth = { id, title };
};

/** Consumes a unified `AuthStateUpdate` from either `auth_start` or `auth_state`. */
export const handleAuthState = async (update: AuthStateUpdate) => {
  const isActive = activeAuth?.id === update.id;
  if (update.status === 'succeeded' && update.agent && !isActive) {
    handleAgentLoggedIn(update.agent);
    return;
  }
  if (!isActive) return;

  closePendingToast?.();
  closePendingToast = undefined;
  const title = activeAuth?.title || agentDisplayName(update.id);

  switch (update.status) {
    case 'pending': {
      if (activeAuth?.closeSheet || activeAuth?.target) break;
      closePendingToast = Toast.open({
        type: 'loading',
        content: i18n.get('login.starting'),
        duration: 5 * 60 * 1000,
      });
      break;
    }
    case 'browser': {
      if (!update.target) break;
      activeAuth?.closeSheet?.();
      if (activeAuth) activeAuth = { ...activeAuth, target: update.target, closeSheet: undefined };
      openScreen(update.target);
      break;
    }
    case 'url': {
      if (!update.url) break;
      activeAuth?.closeSheet?.();
      if (activeAuth) activeAuth = { ...activeAuth, closeSheet: undefined };
      try {
        await openExternalUrl(update.url);
      } catch {
        Toast.open('error', i18n.get('login.failed'));
      }
      break;
    }
    case 'device_code': {
      if (!update.url || !update.code) break;
      activeAuth?.closeSheet?.();
      const closeSheet = openDeviceCodeSheet({
        title: i18n.get('login.deviceCodeTitle', title),
        url: update.url,
        code: update.code,
        onCancel: () => {
          agentApi.cancelAuth(update.id).catch(() => {});
        },
      });
      if (activeAuth) activeAuth = { ...activeAuth, closeSheet };
      break;
    }
    case 'cli': {
      closeActiveUi(false);
      openCommandFallbackSheet({
        title: i18n.get('login.cliTitle', title),
        description: i18n.get('login.cliDesc'),
        command: update.command,
      });
      break;
    }
    case 'succeeded': {
      closeActiveUi(true);
      Toast.open('success', i18n.get('login.succeeded'));
      if (update.agent) handleAgentLoggedIn(update.agent);
      break;
    }
    case 'failed': {
      closeActiveUi(true);
      Toast.open('error', update.error || i18n.get('login.failed'));
      break;
    }
    case 'cancelled': {
      closeActiveUi(false);
      break;
    }
  }
};

/** Starts remote login for `agent` when the user taps the Sign In button on an `auth_required` error. */
export const startAgentLogin = async (agent: string, methods: AuthMethodInfo[] = []) => {
  if (agentdeckStore.connection !== 'connected') {
    Toast.open('warning', i18n.get('error.remoteNotConnected'));
    return;
  }
  try {
    let selected: AuthMethodInfo | undefined;
    if (methods.length > 1) {
      const picked = await ActionSheet.open({
        title: i18n.get('login.chooseMethod', agentDisplayName(agent)),
        actions: methods.map((method) => ({ label: method.name, value: method.id })),
        cancelText: i18n.get('global.cancel'),
      });
      if (!picked?.value) return;
      selected = methods.find((method) => method.id === String(picked.value));
    } else if (methods.length === 1) {
      selected = methods[0];
    }
    let apiKey: string | undefined;
    if (selected?.input === 'api_key') {
      const agentName = agentDisplayName(agent);
      apiKey = await openSecretInputSheet({
        title: selected.name || agentName,
        description: selected.description || i18n.get('login.apiKeyDesc', agentName),
      });
      if (!apiKey) return;
    }
    beginAuth(agent, agentDisplayName(agent));
    const state = await agentApi.startAuth(agent, {
      type: 'agent',
      agent,
      ...(selected?.id ? { methodId: selected.id } : {}),
      ...(apiKey ? { apiKey } : {}),
    });
    await handleAuthState(state);
  } catch (error) {
    closeActiveUi(false);
    showErrorToast(error instanceof Error ? error.message : i18n.get('login.failed'));
  }
};

/** Starts a remote CLI authorization flow when the user taps an `agentdeck-auth` card. */
export const startToolAuth = async ({ title, command, cwd, resume }: ToolAuthRequest) => {
  if (agentdeckStore.connection !== 'connected' && !isConnecting()) {
    Toast.open('warning', i18n.get('error.remoteNotConnected'));
    return;
  }
  const id = crypto.randomUUID();
  const sessionId = getOpenSessionId();
  const session = sessionId ? getSession(sessionId) : undefined;
  const resumePayload =
    session && !session.pendingCreation
      ? {
          agent: session.agent,
          sessionId: session.sessionId,
          prompt: resume || DEFAULT_RESUME_PROMPT,
        }
      : undefined;
  beginAuth(id, title);
  try {
    const state = await agentApi.startAuth(id, { type: 'command', command, ...(cwd ? { cwd } : {}) }, resumePayload);
    await handleAuthState(state);
  } catch (error) {
    closeActiveUi(false);
    showErrorToast(error instanceof Error ? error.message : i18n.get('login.failed'));
  }
};
