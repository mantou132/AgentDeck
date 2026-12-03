import { ActionSheet } from '@mantou/tap-ui/elements/action-sheet';
import { Sheet } from '@mantou/tap-ui/elements/sheet';
import { Stack } from '@mantou/tap-ui/elements/stack';
import { Toast } from '@mantou/tap-ui/elements/toast';
import { isTauri } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import type { AuthMethodInfo, LoginStateUpdate } from 'src/agent/api';
import { agentApi } from 'src/agent/transport';
import { i18n } from 'src/i18n';
import { openScreen } from 'src/navigation';
import { handleAgentLoggedIn } from 'src/state/sessions';
import { agentdeckStore, hostAgents } from 'src/state/store';

type CloseHandle = () => void;

let activeLogin: { agent: string; target?: string; closeSheet?: CloseHandle } | undefined;

const closeActiveUi = (popScreen = true) => {
  const current = activeLogin;
  activeLogin = undefined;
  current?.closeSheet?.();
  if (popScreen && current?.target) {
    Stack.instance?.pop();
  }
};

const copyText = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text);
    Toast.open('success', i18n.get('global.copied'));
  } catch {
    Toast.open('error', i18n.get('global.copyFailed'));
  }
};

const openExternalUrl = async (url: string) => {
  if (isTauri()) {
    await openUrl(url);
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
};

const openDeviceCodeSheet = (agent: string, url: string, code: string): CloseHandle => {
  const agentName = hostAgents().find((item) => item.id === agent)?.name || agent;
  const result = Sheet.open({
    maskClosable: true,
    body: html`
      <div class="flex flex-col gap-4">
        <div>
          <h3 class="m-0 font-display text-base font-bold text-highlight">${i18n.get('login.deviceCodeTitle', agentName)}</h3>
          <p class="mt-1 mb-0 text-xs leading-relaxed text-describe">${i18n.get('login.deviceCodeDesc')}</p>
        </div>
        <div class="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-light px-4 py-3">
          <code class="select-text font-mono text-lg font-bold tracking-widest text-highlight">${code}</code>
          <button
            type="button"
            class="cursor-pointer rounded-lg border border-border bg-bg px-3 py-1.5 text-xs font-semibold text-highlight"
            @click=${() => copyText(code)}
          >
            ${i18n.get('global.copy')}
          </button>
        </div>
        <div class="flex gap-2">
          <button
            type="button"
            class="flex-1 cursor-pointer rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-white"
            @click=${() => openExternalUrl(url)}
          >
            ${i18n.get('login.openBrowser')}
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-xl border border-border bg-bg-light px-4 py-2.5 text-sm font-semibold text-describe"
            @click=${() => {
              agentApi.cancelLogin(agent).catch(() => {});
              result.sheet.close(null);
            }}
          >
            ${i18n.get('global.cancel')}
          </button>
        </div>
      </div>
    `,
  });
  return () => result.sheet.close(null);
};

const openApiKeySheet = (agent: string, method: AuthMethodInfo) => {
  const agentName = hostAgents().find((item) => item.id === agent)?.name || agent;
  return new Promise<string | undefined>((resolve) => {
    let value = '';
    const submit = (event?: Event) => {
      event?.preventDefault();
      const trimmed = value.trim();
      if (!trimmed) return;
      resolve(trimmed);
      result.sheet.close(null);
    };
    const result = Sheet.open({
      maskClosable: true,
      body: html`
        <form class="flex flex-col gap-4" @submit=${submit}>
          <div>
            <h3 class="m-0 font-display text-base font-bold text-highlight">${method.name || agentName}</h3>
            <p class="mt-1 mb-0 text-xs leading-relaxed text-describe">
              ${method.description || i18n.get('login.apiKeyDesc', agentName)}
            </p>
          </div>
          <input
            type="password"
            class="box-border h-11 w-full rounded-xl border border-border-strong bg-bg px-3.5 font-mono text-sm text-highlight outline-none placeholder:text-disabled"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder=${i18n.get('login.apiKeyPlaceholder')}
            @input=${(event: InputEvent) => {
              value = (event.target as HTMLInputElement).value;
            }}
          />
          <div class="flex gap-2">
            <button
              type="submit"
              class="flex-1 cursor-pointer rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-white"
            >
              ${i18n.get('login.action')}
            </button>
            <button
              type="button"
              class="cursor-pointer rounded-xl border border-border bg-bg-light px-4 py-2.5 text-sm font-semibold text-describe"
              @click=${() => result.sheet.close(null)}
            >
              ${i18n.get('global.cancel')}
            </button>
          </div>
        </form>
      `,
    });
    result.finally(() => resolve(undefined));
  });
};

const openCliFallbackSheet = (agent: string, command: string): CloseHandle => {
  const agentName = hostAgents().find((item) => item.id === agent)?.name || agent;
  const result = Sheet.open({
    maskClosable: true,
    body: html`
      <div class="flex flex-col gap-4">
        <div>
          <h3 class="m-0 font-display text-base font-bold text-highlight">${i18n.get('login.cliTitle', agentName)}</h3>
          <p class="mt-1 mb-0 text-xs leading-relaxed text-describe">${i18n.get('login.cliDesc')}</p>
        </div>
        <div class="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-light px-3.5 py-2.5">
          <code class="select-text min-w-0 flex-1 overflow-x-auto font-mono text-xs text-highlight">${command}</code>
          <button
            type="button"
            class="shrink-0 cursor-pointer rounded-lg border border-border bg-bg px-3 py-1.5 text-xs font-semibold text-highlight"
            @click=${() => copyText(command)}
          >
            ${i18n.get('global.copy')}
          </button>
        </div>
        <button
          type="button"
          class="cursor-pointer rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-white"
          @click=${() => result.sheet.close(null)}
        >
          ${i18n.get('global.close')}
        </button>
      </div>
    `,
  });
  return () => result.sheet.close(null);
};

/** Consumes a `LoginStateUpdate` from either `agent_login_start` or `agent_login_state`. */
export const handleLoginState = async (update: LoginStateUpdate) => {
  switch (update.status) {
    case 'pending': {
      activeLogin = { agent: update.agent };
      Toast.open('info', i18n.get('login.starting'));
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
      const closeSheet = openDeviceCodeSheet(update.agent, update.url, update.code);
      activeLogin = { agent: update.agent, closeSheet };
      break;
    }
    case 'cli': {
      closeActiveUi(false);
      const command = update.command || `agentdeckd login ${update.agent}`;
      openCliFallbackSheet(update.agent, command);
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
      const agentName = hostAgents().find((item) => item.id === agent)?.name || agent;
      const picked = await ActionSheet.open({
        title: i18n.get('login.chooseMethod', agentName),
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
      apiKey = await openApiKeySheet(agent, selected);
      if (!apiKey) return;
    }
    const state = await agentApi.startLogin(agent, selected?.id, apiKey);
    await handleLoginState(state);
  } catch (error) {
    Toast.open('error', error instanceof Error ? error.message : i18n.get('login.failed'));
  }
};
