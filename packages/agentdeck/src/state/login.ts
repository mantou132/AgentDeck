import { ActionSheet } from '@mantou/tap-ui/elements/action-sheet';
import { Stack } from '@mantou/tap-ui/elements/stack';
import { Toast } from '@mantou/tap-ui/elements/toast';
import type { AuthMethodInfo, LoginStateUpdate } from 'src/agent/api';
import { agentApi } from 'src/agent/transport';
import { i18n } from 'src/i18n';
import { openScreen } from 'src/navigation';
import {
  type CloseHandle,
  openCommandFallbackSheet,
  openDeviceCodeSheet,
  openExternalUrl,
  openSecretInputSheet,
} from 'src/state/remote-auth';
import { handleAgentLoggedIn } from 'src/state/sessions';
import { agentdeckStore, hostAgents } from 'src/state/store';

let activeLogin: { agent: string; target?: string; closeSheet?: CloseHandle } | undefined;
let closePendingToast: CloseHandle | undefined;

const agentDisplayName = (agent: string) => hostAgents().find((item) => item.id === agent)?.name || agent;

const closeActiveUi = (popScreen = true) => {
  const current = activeLogin;
  activeLogin = undefined;
  current?.closeSheet?.();
  if (popScreen && current?.target) {
    Stack.instance?.pop();
  }
};

/** Consumes a `LoginStateUpdate` from either `agent_login_start` or `agent_login_state`. */
export const handleLoginState = async (update: LoginStateUpdate) => {
  closePendingToast?.();
  closePendingToast = undefined;
  switch (update.status) {
    case 'pending': {
      activeLogin = { agent: update.agent };
      closePendingToast = Toast.open({
        type: 'loading',
        content: i18n.get('login.starting'),
        duration: 5 * 60 * 1000,
      });
      break;
    }
    case 'browser': {
      if (!update.target) break;
      activeLogin?.closeSheet?.();
      activeLogin = { agent: update.agent, target: update.target };
      openScreen(update.target);
      break;
    }
    case 'url': {
      if (!update.url) break;
      activeLogin?.closeSheet?.();
      activeLogin = { agent: update.agent };
      try {
        await openExternalUrl(update.url);
      } catch {
        Toast.open('error', i18n.get('login.failed'));
      }
      break;
    }
    case 'device_code': {
      if (!update.url || !update.code) break;
      activeLogin?.closeSheet?.();
      const closeSheet = openDeviceCodeSheet({
        title: i18n.get('login.deviceCodeTitle', agentDisplayName(update.agent)),
        url: update.url,
        code: update.code,
        onCancel: () => {
          agentApi.cancelLogin(update.agent).catch(() => {});
        },
      });
      activeLogin = { agent: update.agent, closeSheet };
      break;
    }
    case 'cli': {
      closeActiveUi(false);
      const command = update.command || `agentdeckd agent login ${update.agent}`;
      openCommandFallbackSheet({
        title: i18n.get('login.cliTitle', agentDisplayName(update.agent)),
        description: i18n.get('login.cliDesc'),
        command,
      });
      break;
    }
    case 'succeeded': {
      closeActiveUi(true);
      Toast.open('success', i18n.get('login.succeeded'));
      handleAgentLoggedIn(update.agent);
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
    const state = await agentApi.startLogin(agent, selected?.id, apiKey);
    await handleLoginState(state);
  } catch (error) {
    Toast.open('error', error instanceof Error ? error.message : i18n.get('login.failed'));
  }
};
