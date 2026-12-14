import type { TemplateResult } from '@mantou/gem';

export type EmptyTone = '' | 'primary' | 'positive' | 'negative';

const toneClasses: Record<EmptyTone, string> = {
  '': 'text-describe',
  primary: 'text-primary',
  positive: 'text-positive',
  negative: 'text-negative',
};

const style = css`
  :scope {
    display: grid;
    place-items: center;
    align-content: center;
    padding: 3rem 1.5rem;
    text-align: center;
  }
`;

/** Centered empty, loading, or status placeholder: optional icon, heading, description, and actions. */
@customElement('deck-empty')
@adoptedStyle(style)
export class DeckEmptyElement extends GemElement {
  @attribute heading: string;
  @attribute description: string;
  @attribute tone: EmptyTone;
  @property icon?: string | Element | TemplateResult;
  @property actions?: TemplateResult;

  #renderIcon = () => {
    if (!this.icon) return '';
    if (typeof this.icon === 'string' || this.icon instanceof Element) {
      return html`<tap-use class="size-6 ${toneClasses[this.tone] || toneClasses['']}" .element=${this.icon}></tap-use>`;
    }
    return this.icon;
  };

  @template()
  #render = () => html`
    ${this.#renderIcon()}
    <h2
      v-if=${Boolean(this.heading)}
      class="${this.icon ? 'mt-3' : 'mt-0'} mb-0 font-display text-lg font-semibold tracking-[-0.02em] text-highlight"
    >
      ${this.heading}
    </h2>
    <p
      v-if=${Boolean(this.description)}
      class="${this.heading ? 'mt-1.5' : this.icon ? 'mt-3' : 'mt-0'} mb-0 max-w-[320px] text-sm leading-relaxed text-describe ${this.tone === 'negative' ? 'select-text' : ''}"
    >
      ${this.description}
    </p>
    <div v-if=${Boolean(this.actions)} class="mt-5 flex flex-wrap items-center justify-center gap-3">
      ${this.actions}
    </div>
  `;
}
