import type { TemplateResult } from '@mantou/gem';
import { Sheet } from '@mantou/tap-ui/elements/sheet';
import { Toast } from '@mantou/tap-ui/elements/toast';
import { isTauri } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { i18n } from 'src/i18n';

export type CloseHandle = () => void;
export type AuthLabel = string | TemplateResult;

export interface DeviceCodeSheetOptions {
  title: AuthLabel;
  description?: AuthLabel;
  url: string;
  code: string;
  onCancel?: () => void;
}

export interface SecretInputSheetOptions {
  title: AuthLabel;
  description: AuthLabel;
  placeholder?: AuthLabel;
  submitLabel?: AuthLabel;
}

export interface CommandFallbackSheetOptions {
  title: AuthLabel;
  description: AuthLabel;
  command: string;
}

const copyText = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text);
    Toast.open('success', i18n.get('global.copied'));
  } catch {
    Toast.open('error', i18n.get('global.copyFailed'));
  }
};

export const openExternalUrl = async (url: string) => {
  if (isTauri()) {
    await openUrl(url);
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
};

export const openDeviceCodeSheet = ({
  title,
  description,
  url,
  code,
  onCancel,
}: DeviceCodeSheetOptions): CloseHandle => {
  const result = Sheet.open({
    maskClosable: true,
    header: title,
    body: html`
      <div class="flex flex-col gap-4">
        <p class="m-0 text-xs leading-relaxed text-describe">${description ?? i18n.get('login.deviceCodeDesc')}</p>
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
              onCancel?.();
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

export const openSecretInputSheet = ({ title, description, placeholder, submitLabel }: SecretInputSheetOptions) => {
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
      header: title,
      body: html`
        <form class="flex flex-col gap-4" @submit=${submit}>
          <p class="m-0 text-xs leading-relaxed text-describe">${description}</p>
          <input
            type="password"
            class="box-border h-11 w-full rounded-xl border border-border-strong bg-bg px-3.5 font-mono text-sm text-highlight outline-none placeholder:text-disabled"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder=${placeholder ?? i18n.get('login.apiKeyPlaceholder')}
            @input=${(event: InputEvent) => {
              value = (event.target as HTMLInputElement).value;
            }}
          />
          <div class="flex gap-2">
            <button
              type="submit"
              class="flex-1 cursor-pointer rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-white"
            >
              ${submitLabel ?? i18n.get('login.action')}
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

export const openCommandFallbackSheet = ({ title, description, command }: CommandFallbackSheetOptions): CloseHandle => {
  const result = Sheet.open({
    maskClosable: true,
    header: title,
    body: html`
      <div class="flex flex-col gap-4">
        <p class="m-0 text-xs leading-relaxed text-describe">${description}</p>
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
