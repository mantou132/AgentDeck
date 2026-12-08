import type { Emitter } from '@mantou/gem/lib/decorators';
import { i18n } from 'src/i18n';
import type { AuthLabel } from 'src/state/remote-auth';
import { agentdeckStore } from 'src/state/store';

@customElement('deck-secret-input-form')
@connectStore(agentdeckStore)
export class DeckSecretInputFormElement extends GemElement {
  @property description?: AuthLabel;
  @property placeholder?: AuthLabel;
  @property submitLabel?: AuthLabel;
  @emitter submitValue: Emitter<string>;
  @emitter cancel: Emitter<null>;

  #state = createState({ value: '' });

  #onSubmit = (event: Event) => {
    event.preventDefault();
    if (agentdeckStore.connection !== 'connected') return;
    const trimmed = this.#state.value.trim();
    if (!trimmed) return;
    this.submitValue(trimmed);
  };

  @template()
  #render = () => {
    const disabled = agentdeckStore.connection !== 'connected' || !this.#state.value.trim();
    return html`
      <form class="flex flex-col gap-4" @submit=${this.#onSubmit}>
        <p class="m-0 text-xs leading-relaxed text-describe">${this.description}</p>
        <input
          type="password"
          class="box-border h-11 w-full rounded-xl border border-border-strong bg-bg px-3.5 font-mono text-sm text-highlight outline-none placeholder:text-disabled"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          placeholder=${this.placeholder ?? i18n.get('login.apiKeyPlaceholder')}
          @input=${(event: InputEvent) => {
            this.#state({ value: (event.target as HTMLInputElement).value });
          }}
        />
        <div class="flex gap-2">
          <button
            type="submit"
            class="flex-1 cursor-pointer rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-white disabled:cursor-default disabled:opacity-45"
            ?disabled=${disabled}
          >
            ${this.submitLabel ?? i18n.get('login.action')}
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-xl border border-border bg-bg-light px-4 py-2.5 text-sm font-semibold text-describe"
            @click=${() => this.cancel(null)}
          >
            ${i18n.get('global.cancel')}
          </button>
        </div>
      </form>
    `;
  };
}
