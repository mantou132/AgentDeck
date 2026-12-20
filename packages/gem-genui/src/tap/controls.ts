import {
  adoptedStyle,
  attribute,
  boolattribute,
  createState,
  css,
  customElement,
  type Emitter,
  GemElement,
  globalemitter,
  html,
  mounted,
  property,
  shadow,
  template,
} from '@mantou/gem';

// Register HTML-attribute-friendly Tap UI primitives directly.
import '@mantou/tap-ui/elements/badge';
import '@mantou/tap-ui/elements/button';
import '@mantou/tap-ui/elements/cell';
import '@mantou/tap-ui/elements/checkbox';
import '@mantou/tap-ui/elements/collapse';
import '@mantou/tap-ui/elements/divider';
import '@mantou/tap-ui/elements/input';
import '@mantou/tap-ui/elements/radio';
import '@mantou/tap-ui/elements/rate';
import '@mantou/tap-ui/elements/rolling-number';
import '@mantou/tap-ui/elements/segmented';
import '@mantou/tap-ui/elements/select';
import '@mantou/tap-ui/elements/slider';
import '@mantou/tap-ui/elements/stepper';
import '@mantou/tap-ui/elements/switch';
import '@mantou/tap-ui/elements/tag';

type ParsedOption = {
  label: string;
  value: string;
  description?: string;
  disabled?: boolean;
};

function readChildOptions(host: Element): ParsedOption[] {
  const options: ParsedOption[] = [];
  for (const child of host.children) {
    const tag = child.tagName.toLowerCase();
    if (tag !== 'option' && tag !== 'gen-option') continue;
    const label = (child.getAttribute('label') || child.textContent || '').trim();
    const value = child.hasAttribute('value') ? child.getAttribute('value') || '' : label;
    const description = child.getAttribute('description') || undefined;
    const disabled = child.hasAttribute('disabled');
    if (label || value) {
      options.push({ label: label || value, value, description, disabled });
    }
  }
  return options;
}

const blockStyle = css`
  :host(:where(:not([hidden]))) {
    display: block;
    width: 100%;
  }
  .hidden-slot {
    display: none;
  }
  tap-segmented,
  tap-select,
  tap-radio-group,
  tap-checkbox-group {
    width: 100%;
  }
`;

const choiceGroupStyle = css`
  .heading {
    margin-bottom: 0.4rem;
    font-size: var(--text-xs, 0.8em);
    line-height: 1.4;
    color: var(--color-describe, rgba(127, 127, 127, 0.85));
  }
  :is(tap-radio-group, tap-checkbox-group)[orientation='vertical'] {
    display: block;
    margin-block-start: 0;
  }
  /* Match gen-list chrome and outrank tap-ui's :state(tap-list) grouped-list radius & item rules. */
  :is(tap-radio-group, tap-checkbox-group)[orientation='vertical']:state(tap-list) > div[class] {
    display: block;
    overflow: hidden;
    border: var(--default-border-width, 1px) solid var(--color-border, rgba(127, 127, 127, 0.2));
    border-radius: var(--radius-xl, 12px);
    background: var(--color-bg-light, rgba(127, 127, 127, 0.06));
  }
  :is(tap-radio-group, tap-checkbox-group)[orientation='vertical']:state(tap-list) :is(tap-radio, tap-checkbox)[class] {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    min-height: 3rem;
    padding: 0.6rem 1rem;
    box-sizing: border-box;
    font-size: 1em;
    line-height: 1.4;
    color: var(--color-highlight, inherit);
    margin-top: calc(-1 * var(--default-border-width, 1px));
    border-top: var(--default-border-width, 1px) solid var(--color-border, rgba(127, 127, 127, 0.2));
  }
  :is(tap-radio-group, tap-checkbox-group)[orientation='vertical']:state(tap-list)
    :is(tap-radio, tap-checkbox)[class]:active {
    background: var(--color-bg-hover, rgba(127, 127, 127, 0.08));
  }
  :is(tap-radio-group, tap-checkbox-group)[orientation='vertical']:state(tap-list)
    :is(tap-radio, tap-checkbox)[class]::after {
    display: none;
  }
  :is(tap-radio-group, tap-checkbox-group)[orientation='horizontal'] {
    gap: 0.5rem 1.25rem;
  }
  :is(tap-radio-group, tap-checkbox-group)[orientation='horizontal'] :is(tap-radio, tap-checkbox) {
    line-height: 1.45;
  }
`;

function observeOptions(host: Element, onUpdate: (options: ParsedOption[]) => void): () => void {
  let lastSig = '[]';
  const sync = () => {
    const options = readChildOptions(host);
    const sig = JSON.stringify(options);
    if (sig === lastSig) return;
    lastSig = sig;
    onUpdate(options);
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(host, { childList: true, subtree: true, characterData: true, attributes: true });
  return () => observer.disconnect();
}

/** HTML-friendly wrapper around `<tap-segmented>` accepting `<option>` children. */
@customElement('gen-segmented')
@adoptedStyle(blockStyle)
@shadow()
export class GenSegmentedElement extends GemElement {
  @attribute value: string;
  @boolattribute disabled: boolean;
  @boolattribute small: boolean;
  @globalemitter change: Emitter<string>;

  #state = createState({ options: [] as ParsedOption[] });

  @mounted()
  #watch = () => observeOptions(this, (options) => this.#state({ options }));

  #onChange = (event: CustomEvent<string>) => {
    event.stopPropagation();
    this.change(event.detail);
  };

  @template()
  #render = () => html`
    <div class="hidden-slot"><slot></slot></div>
    <tap-segmented
      ?disabled=${this.disabled}
      ?small=${this.small}
      .options=${this.#state.options}
      .value=${this.value}
      @change=${this.#onChange}
    ></tap-segmented>
  `;
}

/** HTML-friendly wrapper around `<tap-select>` accepting `<option>` children. */
@customElement('gen-select')
@adoptedStyle(blockStyle)
@shadow()
export class GenSelectElement extends GemElement {
  @attribute value: string;
  @attribute placeholder: string;
  @boolattribute disabled: boolean;
  @globalemitter change: Emitter<string>;

  #state = createState({ options: [] as ParsedOption[] });

  @mounted()
  #watch = () => observeOptions(this, (options) => this.#state({ options }));

  #onChange = (event: CustomEvent<string>) => {
    event.stopPropagation();
    this.change(event.detail);
  };

  @template()
  #render = () => html`
    <div class="hidden-slot"><slot></slot></div>
    <tap-select
      placeholder=${this.placeholder}
      ?disabled=${this.disabled}
      .options=${this.#state.options}
      .value=${this.value}
      @change=${this.#onChange}
    ></tap-select>
  `;
}

/** HTML-friendly wrapper around `<tap-radio-group>` accepting `<option>` children. */
@customElement('gen-radio-group')
@adoptedStyle(blockStyle)
@adoptedStyle(choiceGroupStyle)
@shadow()
export class GenRadioGroupElement extends GemElement {
  @attribute value: string;
  @attribute heading: string;
  @attribute orientation: 'vertical' | 'horizontal' | '';
  @boolattribute disabled: boolean;
  @globalemitter change: Emitter<string>;

  #state = createState({ options: [] as ParsedOption[] });

  @mounted()
  #watch = () => observeOptions(this, (options) => this.#state({ options }));

  #onChange = (event: CustomEvent<string>) => {
    event.stopPropagation();
    this.change(event.detail);
  };

  @template()
  #render = () => html`
    <div class="hidden-slot"><slot></slot></div>
    <div class="heading" v-if=${Boolean(this.heading)}>${this.heading}</div>
    <tap-radio-group
      orientation=${this.orientation === 'horizontal' ? 'horizontal' : 'vertical'}
      ?disabled=${this.disabled}
      .tapList=${this.orientation !== 'horizontal'}
      .options=${this.#state.options}
      .value=${this.value}
      @change=${this.#onChange}
    ></tap-radio-group>
  `;
}

/** HTML-friendly wrapper around `<tap-checkbox-group>` accepting `<option>` children. */
@customElement('gen-checkbox-group')
@adoptedStyle(blockStyle)
@adoptedStyle(choiceGroupStyle)
@shadow()
export class GenCheckboxGroupElement extends GemElement {
  @attribute heading: string;
  @attribute orientation: 'vertical' | 'horizontal' | '';
  @boolattribute disabled: boolean;
  @property value?: string[];
  @globalemitter change: Emitter<string[]>;

  #state = createState({ options: [] as ParsedOption[] });

  @mounted()
  #watch = () => observeOptions(this, (options) => this.#state({ options }));

  #onChange = (event: CustomEvent<string[]>) => {
    event.stopPropagation();
    this.change(event.detail);
  };

  @template()
  #render = () => html`
    <div class="hidden-slot"><slot></slot></div>
    <div class="heading" v-if=${Boolean(this.heading)}>${this.heading}</div>
    <tap-checkbox-group
      orientation=${this.orientation === 'horizontal' ? 'horizontal' : 'vertical'}
      ?disabled=${this.disabled}
      .tapList=${this.orientation !== 'horizontal'}
      .options=${this.#state.options}
      .value=${this.value ?? []}
      @change=${this.#onChange}
    ></tap-checkbox-group>
  `;
}
