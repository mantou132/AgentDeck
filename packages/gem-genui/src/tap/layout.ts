import {
  adoptedStyle,
  attribute,
  boolattribute,
  css,
  customElement,
  GemElement,
  html,
  shadow,
  template,
} from '@mantou/gem';

const slottedCommonStyle = css`
  ::slotted(small) {
    font-size: var(--text-xs, 0.8em);
    line-height: 1.45;
    color: var(--color-describe, rgba(127, 127, 127, 0.85));
  }
  ::slotted(tap-tag) {
    white-space: nowrap;
    flex-shrink: 0;
  }
  ::slotted(tap-checkbox),
  ::slotted(tap-radio) {
    line-height: 1.4;
  }
  ::slotted(p),
  ::slotted(tap-divider) {
    margin: 0;
  }
`;

const cardStyle = css`
  :host(:where(:not([hidden]))) {
    display: block;
    margin: 0.7rem 0;
    padding: 1rem;
    border: var(--default-border-width, 1px) solid var(--color-border, rgba(127, 127, 127, 0.2));
    border-radius: var(--radius-xl, 12px);
    background: var(--color-bg-light, rgba(127, 127, 127, 0.06));
  }
  .inner {
    display: grid;
    gap: 0.75rem;
  }
  .inner > ::slotted(*) {
    min-width: 0;
  }
  .inner > ::slotted(gen-card),
  .inner > ::slotted(gen-list),
  .inner > ::slotted(tap-cell-group) {
    margin: 0;
  }
  /* Controls inside a light card surface step down to page background for clear field contrast. */
  .inner > ::slotted(tap-input),
  .inner > ::slotted(gen-select),
  .inner > ::slotted(gen-list),
  .inner > ::slotted(gen-radio-group),
  .inner > ::slotted(gen-checkbox-group) {
    --color-bg-light: var(--color-bg, #fff);
  }
  .inner > ::slotted(tap-rate) {
    justify-self: start;
  }
`;

/** Bordered surface container with built-in vertical spacing. */
@customElement('gen-card')
@adoptedStyle(slottedCommonStyle)
@adoptedStyle(cardStyle)
@shadow()
export class GenCardElement extends GemElement {
  @template()
  #render = () => html`<div class="inner"><slot></slot></div>`;
}

const stackStyle = css`
  :host(:where(:not([hidden]))) {
    display: grid;
    gap: var(--gen-gap, 0.75rem);
  }
  :host([dense]) {
    --gen-gap: 0.4rem;
  }
  ::slotted(*) {
    min-width: 0;
  }
  ::slotted(gen-card),
  ::slotted(gen-list),
  ::slotted(tap-cell-group) {
    margin: 0;
  }
`;

/** Vertical stack layout with consistent gap. */
@customElement('gen-stack')
@adoptedStyle(slottedCommonStyle)
@adoptedStyle(stackStyle)
@shadow()
export class GenStackElement extends GemElement {
  @boolattribute dense: boolean;

  @template()
  #render = () => html`<slot></slot>`;
}

const rowStyle = css`
  :host(:where(:not([hidden]))) {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gen-gap, 0.75rem);
  }
  :host([nowrap]) {
    flex-wrap: nowrap;
  }
  :host([dense]) {
    --gen-gap: 0.4rem;
  }
  :host([align='between']) {
    justify-content: space-between;
  }
  :host([align='end']) {
    justify-content: flex-end;
  }
  :host([align='center']) {
    justify-content: center;
  }
  ::slotted(*) {
    min-width: 0;
  }
  ::slotted(tap-badge),
  ::slotted(tap-button),
  ::slotted(tap-switch),
  ::slotted(tap-stepper) {
    flex-shrink: 0;
  }
`;

/** Horizontal flex row container. Use `nowrap` or `<gen-spacer>` for key-value lines. */
@customElement('gen-row')
@adoptedStyle(slottedCommonStyle)
@adoptedStyle(rowStyle)
@shadow()
export class GenRowElement extends GemElement {
  @boolattribute nowrap: boolean;
  @boolattribute dense: boolean;
  @attribute align: 'between' | 'center' | 'end' | '';

  @template()
  #render = () => html`<slot></slot>`;
}

const gridStyle = css`
  :host(:where(:not([hidden]))) {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
    gap: var(--gen-gap, 0.75rem);
  }
  :host([columns='2']) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  :host([columns='3']) {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  ::slotted(*) {
    min-width: 0;
  }
  ::slotted(gen-card),
  ::slotted(gen-list) {
    margin: 0;
  }
`;

/** Responsive phone-first grid (defaults to 2 columns on ~320px cards). */
@customElement('gen-grid')
@adoptedStyle(slottedCommonStyle)
@adoptedStyle(gridStyle)
@shadow()
export class GenGridElement extends GemElement {
  @attribute columns: '2' | '3' | '';

  @template()
  #render = () => html`<slot></slot>`;
}

const spacerStyle = css`
  :host {
    flex: 1 1 0;
    min-width: 0;
  }
`;

/** Flexible spacer that pushes trailing siblings in a `<gen-row>` to the right. */
@customElement('gen-spacer')
@adoptedStyle(spacerStyle)
@shadow()
export class GenSpacerElement extends GemElement {}

const statStyle = css`
  :host(:where(:not([hidden]))) {
    display: grid;
    gap: 0.15rem;
  }
  .value {
    color: var(--color-highlight, inherit);
    font-family: var(--font-display, inherit);
    font-size: 1.6em;
    font-weight: 720;
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }
  :host([tone='positive']) .value {
    color: var(--color-positive, #16a34a);
  }
  :host([tone='notice']) .value {
    color: var(--color-notice, #d97706);
  }
  :host([tone='negative']) .value {
    color: var(--color-negative, #dc2626);
  }
  .label {
    color: var(--color-describe, #767a91);
    font-size: var(--text-xs, 0.8em);
    line-height: 1.3;
  }
`;

/** Prominent numeric stat with an optional caption and semantic tone. */
@customElement('gen-stat')
@adoptedStyle(statStyle)
@shadow()
export class GenStatElement extends GemElement {
  @attribute value: string;
  @attribute label: string;
  @attribute tone: 'positive' | 'notice' | 'negative' | '';

  @template()
  #render = () => html`
    <span class="value">${this.value}<slot></slot></span>
    <span class="label" v-if=${Boolean(this.label)}>${this.label}</span>
  `;
}

const listStyle = css`
  :host(:where(:not([hidden]))) {
    display: block;
    margin: 0.7rem 0;
    border: var(--default-border-width, 1px) solid var(--color-border, rgba(127, 127, 127, 0.2));
    border-radius: var(--radius-xl, 12px);
    background: var(--color-bg-light, rgba(127, 127, 127, 0.06));
    overflow: hidden;
  }
  ::slotted(:where(:not([hidden]))) {
    display: flex;
    align-items: center;
    gap: 0.5rem 0.75rem;
    min-height: 3rem;
    padding: 0.6rem 1rem;
    margin-top: calc(-1 * var(--default-border-width, 1px));
    border-top: var(--default-border-width, 1px) solid var(--color-border, rgba(127, 127, 127, 0.2));
    box-sizing: border-box;
  }
`;

/** Bordered vertical list where each direct child renders as a divided row. */
@customElement('gen-list')
@adoptedStyle(slottedCommonStyle)
@adoptedStyle(listStyle)
@shadow()
export class GenListElement extends GemElement {
  @template()
  #render = () => html`<slot></slot>`;
}
