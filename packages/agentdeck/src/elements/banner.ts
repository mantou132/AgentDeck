import type { Emitter } from '@mantou/gem/lib/decorators';
import { blockContainer } from '@mantou/tap-ui/lib/styles';
import { icons } from 'src/styles/icons';

export type BannerTone = 'error' | 'notice';

/** Inline status/error banner with icon, wrapping message, and optional trailing action button. */
@customElement('deck-banner')
@adoptedStyle(blockContainer)
export class DeckBannerElement extends GemElement {
  @attribute tone: BannerTone | '';
  @attribute message: string;
  @attribute actionLabel: string;
  @boolattribute actionDisabled: boolean;
  @boolattribute selectable: boolean;
  @emitter action: Emitter<null>;

  get #tone(): BannerTone {
    return this.tone === 'notice' ? 'notice' : 'error';
  }

  @template()
  #render = () => {
    const notice = this.#tone === 'notice';
    return html`
      <div
        role=${notice ? 'status' : 'alert'}
        class=${classMap({
          'flex items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-2.5 text-xs leading-relaxed': true,
          'border-notice/25 bg-notice/[0.06] text-notice': notice,
          'border-negative/25 bg-negative/[0.06] text-negative': !notice,
        })}
      >
        <div class="flex min-w-0 flex-1 items-start gap-2">
          <tap-use class="mt-0.5 size-4 shrink-0" .element=${icons.error}></tap-use>
          <span class=${classMap({ 'min-w-0 flex-1 break-words': true, 'select-text': this.selectable })}>
            ${this.message}
          </span>
        </div>
        <button
          v-if=${!!this.actionLabel}
          type="button"
          class=${classMap({
            'shrink-0 cursor-pointer whitespace-nowrap rounded-lg border bg-bg-light px-2.5 py-1 font-semibold transition-opacity active:opacity-75 disabled:cursor-default disabled:opacity-45': true,
            'border-notice/25 text-notice': notice,
            'border-negative/25 text-negative': !notice,
          })}
          ?disabled=${this.actionDisabled}
          @click=${() => this.action(null)}
        >
          ${this.actionLabel}
        </button>
      </div>
    `;
  };
}
