import {
  adoptedStyle,
  attribute,
  boolattribute,
  createRef,
  css,
  customElement,
  type Emitter,
  effect,
  GemElement,
  globalemitter,
  html,
  mounted,
  shadow,
  template,
} from '@mantou/gem';
import { hasInterpolation, type Scope } from './expr.js';
import { isUnsafeUrl, patchChildren, sanitizeFragment, stripIncompleteTail } from './patch.js';
import { type GenActionDetail, type GenChangeDetail, GenRuntime, parseLiteralValue } from './runtime.js';

const BOOLEAN_ATTRS = new Set(['disabled', 'checked', 'hidden', 'readonly', 'required', 'open', 'small', 'round']);
// Attributes evaluated on demand (click/declaration) rather than eagerly interpolated into DOM attributes.
const ACTION_OR_DIRECTIVE_ATTRS = new Set(['set', 'send', 'copy', 'action', 'payload', 'expr', 'name']);
const URL_BOUND_ATTRS = new Set(['href', 'src', 'formaction', 'xlink:href']);

function applyBoundAttr(el: Element, attrName: string, val: unknown): void {
  if (attrName.startsWith('on')) return;
  if (typeof val === 'boolean' || BOOLEAN_ATTRS.has(attrName)) {
    el.toggleAttribute(attrName, Boolean(val));
  } else if (val == null) {
    el.removeAttribute(attrName);
  } else {
    const str = String(val);
    if (URL_BOUND_ATTRS.has(attrName) && isUnsafeUrl(str)) {
      el.removeAttribute(attrName);
      return;
    }
    if (el.getAttribute(attrName) !== str) el.setAttribute(attrName, str);
  }
}

const surfaceStyle = css`
  :host {
    display: block;
    font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    line-height: 1.45;
    color: var(--color-text, inherit);
    overflow-wrap: break-word;
    -webkit-tap-highlight-color: transparent;
  }
  .canvas {
    display: flow-root;
  }
  .canvas > :first-child,
  ::slotted(:first-child) {
    margin-top: 0;
  }
  .canvas > :last-child,
  ::slotted(:last-child) {
    margin-bottom: 0;
  }
  .canvas [hidden],
  ::slotted([hidden]) {
    display: none !important;
  }
  .canvas tap-tag,
  ::slotted(tap-tag) {
    white-space: nowrap;
    flex-shrink: 0;
  }
  .canvas tap-checkbox,
  .canvas tap-radio,
  ::slotted(tap-checkbox),
  ::slotted(tap-radio) {
    line-height: 1.4;
  }
  .canvas small,
  ::slotted(small) {
    font-size: var(--text-xs, 0.8em);
    line-height: 1.45;
    color: var(--color-describe, rgba(127, 127, 127, 0.85));
  }
  .canvas p,
  ::slotted(p) {
    margin: 0;
  }
`;

function isCheckboxLike(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'tap-switch' || tag === 'tap-checkbox') return true;
  if (tag === 'input') {
    const type = (el.getAttribute('type') || '').toLowerCase();
    return type === 'checkbox' || type === 'radio';
  }
  return false;
}

function isNumericControl(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'tap-slider' || tag === 'tap-stepper' || tag === 'tap-rate') return true;
  if (tag === 'input' || tag === 'tap-input') {
    const type = (el.getAttribute('type') || '').toLowerCase();
    return type === 'number' || type === 'range';
  }
  return false;
}

function isMultiValueControl(el: Element): boolean {
  return el.tagName.toLowerCase() === 'gen-checkbox-group';
}

function readInitialControlValue(el: Element): unknown {
  if (isCheckboxLike(el)) return el.hasAttribute('checked');
  const raw = el.getAttribute('value');
  if (isMultiValueControl(el)) {
    if (raw === null) return [];
    const parsed = parseLiteralValue(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  }
  if (raw === null) return isNumericControl(el) ? 0 : '';
  if (isNumericControl(el)) {
    const num = Number(raw);
    return Number.isFinite(num) ? num : 0;
  }
  return raw;
}

function readEventValue(el: Element, event: Event): unknown {
  if (event instanceof CustomEvent && event.detail !== undefined) {
    return isNumericControl(el) ? Number(event.detail) : event.detail;
  }
  const target = el as HTMLInputElement;
  if (isCheckboxLike(el)) return Boolean(target.checked);
  if (isNumericControl(el)) return Number(target.value);
  return target.value;
}

function isActivelyEditing(el: Element): boolean {
  const root = el.getRootNode();
  const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : document.activeElement;
  if (!active) return false;
  if (active === el) return true;
  if (el.shadowRoot?.activeElement) return true;
  return false;
}

function writeControlValue(el: Element, value: unknown): void {
  const target = el as unknown as Record<string, unknown>;
  if (isCheckboxLike(el)) {
    const checked = Boolean(value);
    if (target.checked !== checked) target.checked = checked;
    if (checked) el.setAttribute('checked', '');
    else el.removeAttribute('checked');
    return;
  }
  if (isMultiValueControl(el) || Array.isArray(value)) {
    target.value = Array.isArray(value) ? value : [];
    return;
  }
  const next = isNumericControl(el) ? Number(value ?? 0) : value == null ? '' : String(value);
  // Avoid clobbering cursor position or IME composition while the user is actively typing in a text field.
  if (target.composing) return;
  if (target.value !== next) target.value = next;
  if (!isActivelyEditing(el)) {
    const attrVal = String(next);
    if (el.getAttribute('value') !== attrVal) el.setAttribute('value', attrVal);
  }
}

/**
 * Streaming Generative UI surface.
 * - State is derived in place from controls (`name="..."`) and `<gen-var>` elements
 * - Reactive text and attributes use standard `{{ expr }}` interpolation
 * - Actions use `send="..."`, `set="k = expr"`, `reset`, or custom `action="..."`
 * - Zero `<script>`, zero sandbox
 */
@customElement('gen-surface')
@adoptedStyle(surfaceStyle)
@shadow()
export class GenSurfaceElement extends GemElement {
  @attribute source: string;
  @boolattribute streaming: boolean;
  /** Emitted when the user clicks an element with `send="..."`, `copy="..."`, or `action="..."`. */
  @globalemitter genAction: Emitter<GenActionDetail>;
  /** Emitted whenever user interaction updates runtime state (control edits, `set`, or `reset`). */
  @globalemitter genChange: Emitter<GenChangeDetail>;
  /** Emitted once after the surface mounts so hosts can hydrate persisted state. */
  @globalemitter genReady: Emitter<undefined>;

  #canvasRef = createRef<HTMLDivElement>();
  #runtime = new GenRuntime();
  #textTemplates = new WeakMap<Text, string>();
  #attrTemplates = new WeakMap<Element, Map<string, string>>();
  #lastVarsSignature = '';
  #observer?: MutationObserver;

  get runtime(): GenRuntime {
    return this.#runtime;
  }

  /** Hydrate persisted state into the runtime and immediately sync controls and bindings. */
  hydrate(state: Scope): void {
    this.#runtime.hydrate(state);
    this.#syncBindings();
  }

  get #container(): Element | undefined {
    return this.hasAttribute('source') ? this.#canvasRef.value : this;
  }

  @effect((i) => [i.source, i.streaming])
  #syncSource = () => {
    if (!this.hasAttribute('source')) return;
    const canvas = this.#canvasRef.value;
    if (!canvas) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = stripIncompleteTail(this.source || '');
    sanitizeFragment(tpl.content);
    patchChildren(canvas, tpl.content, this.#runtime.touched, this.#textTemplates);
    this.#syncTree(canvas);
  };

  @mounted()
  #watchLightDom = () => {
    const sync = () => {
      if (this.hasAttribute('source')) return;
      sanitizeFragment(this);
      this.#syncTree(this);
      // Drop mutations caused by our own attribute/text updates so we do not trigger a second pass.
      this.#observer?.takeRecords();
    };

    const observer = new MutationObserver(sync);
    this.#observer = observer;
    observer.observe(this, { childList: true, subtree: true, characterData: true, attributes: true });
    sync();
    this.genReady(undefined);
    return () => {
      observer.disconnect();
      if (this.#observer === observer) this.#observer = undefined;
    };
  };

  #syncTree = (root: Element) => {
    // 1. Seed initial state from controls (`name="..."`) and `<gen-var name="..." value="...">`.
    const computedDefs: Record<string, string> = {};
    const varSigParts: string[] = [];

    for (const el of root.querySelectorAll('gen-var[name]')) {
      const name = el.getAttribute('name')?.trim();
      if (!name) continue;
      const expr = el.getAttribute('expr');
      if (expr?.trim()) {
        computedDefs[name] = expr.trim();
        varSigParts.push(`${name}=${expr.trim()}`);
      } else if (el.hasAttribute('value')) {
        this.#runtime.seedState(name, parseLiteralValue(el.getAttribute('value') || ''));
      }
    }

    for (const el of root.querySelectorAll('[name]:not(gen-var)')) {
      const name = el.getAttribute('name')?.trim();
      if (name) this.#runtime.seedState(name, readInitialControlValue(el));
    }

    const varsSig = varSigParts.join('\0');
    if (varsSig !== this.#lastVarsSignature) {
      this.#lastVarsSignature = varsSig;
      this.#runtime.setComputed(computedDefs);
    }

    // 2. Discover new `{{ expr }}` templates on text nodes and element attributes.
    this.#captureTemplates(root);

    // 3. Apply bindings across controls, attributes, visibility, and text nodes.
    this.#syncBindings(root);
  };

  #captureTemplates = (root: Element) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const textNode = node as Text;
      const raw = textNode.nodeValue || '';
      if (hasInterpolation(raw)) {
        this.#textTemplates.set(textNode, raw);
      }
      node = walker.nextNode();
    }

    for (const el of root.querySelectorAll('*')) {
      if (el.tagName.toLowerCase() === 'gen-var') continue;
      let map = this.#attrTemplates.get(el);
      for (const attr of el.attributes) {
        if (attr.name.startsWith(':') || ACTION_OR_DIRECTIVE_ATTRS.has(attr.name)) continue;
        if (hasInterpolation(attr.value)) {
          if (!map) {
            map = new Map();
            this.#attrTemplates.set(el, map);
          }
          map.set(attr.name, attr.value);
        }
      }
    }
  };

  #syncBindings = (root?: Element) => {
    const container = root ?? this.#container;
    if (!container) return;

    // 1. Two-way bound controls (`name="..."`)
    for (const el of container.querySelectorAll('[name]:not(gen-var)')) {
      const name = el.getAttribute('name')?.trim();
      if (!name || !Object.hasOwn(this.#runtime.scope, name)) continue;
      writeControlValue(el, this.#runtime.scope[name]);
    }

    // 2. Interpolated text nodes (`{{ expr }}`)
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const textNode = node as Text;
      const tpl = this.#textTemplates.get(textNode);
      if (tpl !== undefined) {
        const nextText = this.#runtime.interpolate(tpl);
        if (textNode.nodeValue !== nextText) textNode.nodeValue = nextText;
      }
      node = walker.nextNode();
    }

    // 3. Bound attributes (`:attr="expr"`) and interpolated attributes (`attr="...{{ expr }}..."`)
    for (const el of container.querySelectorAll('*')) {
      if (el.tagName.toLowerCase() === 'gen-var') continue;
      for (const attr of [...el.attributes]) {
        if (!attr.name.startsWith(':') || attr.name.length <= 1) continue;
        try {
          applyBoundAttr(el, attr.name.slice(1), this.#runtime.eval(attr.value));
        } catch {
          // Ignore while streaming before referenced state arrives.
        }
      }
      const attrMap = this.#attrTemplates.get(el);
      if (!attrMap) continue;
      for (const [attrName, tpl] of attrMap) {
        try {
          applyBoundAttr(el, attrName, this.#runtime.evalTemplateValue(tpl));
        } catch {
          // Ignore while streaming before referenced state arrives.
        }
      }
    }
    this.#observer?.takeRecords();
  };

  #onControlChange = (event: Event) => {
    const container = this.#container;
    if (!container) return;
    const control = event
      .composedPath()
      .find(
        (node): node is Element =>
          node instanceof Element &&
          container.contains(node) &&
          node.hasAttribute('name') &&
          node.tagName.toLowerCase() !== 'gen-var',
      );
    if (!control) return;
    if (event.type === 'input' && control.tagName.includes('-')) return;
    const name = control.getAttribute('name')?.trim();
    if (!name) return;
    this.#runtime.setUserValue(name, readEventValue(control, event));
    if (event.type === 'change') {
      const setStmt = control.getAttribute('set');
      if (setStmt) this.#runtime.runSet(setStmt);
    }
    this.#syncBindings(container);
    this.genChange({ state: this.#runtime.state });
  };

  #onClick = (event: Event) => {
    const container = this.#container;
    if (!container) return;
    const isBoundControl = (node: Element) => node.hasAttribute('name') && node.tagName.toLowerCase() !== 'gen-var';
    const trigger = event
      .composedPath()
      .find(
        (node): node is Element =>
          node instanceof Element &&
          container.contains(node) &&
          (node.hasAttribute('send') ||
            node.hasAttribute('copy') ||
            (node.hasAttribute('set') && !isBoundControl(node)) ||
            node.hasAttribute('reset') ||
            node.hasAttribute('action')),
      );
    if (!trigger) return;
    if (trigger.hasAttribute('disabled') || trigger.getAttribute('aria-disabled') === 'true') return;

    let stateChanged = false;
    if (trigger.hasAttribute('reset')) {
      this.#runtime.reset();
      stateChanged = true;
    }
    const setStmt = trigger.getAttribute('set');
    if (setStmt && !isBoundControl(trigger)) {
      this.#runtime.runSet(setStmt);
      stateChanged = true;
    }
    if (stateChanged) {
      this.#syncBindings(container);
      this.genChange({ state: this.#runtime.state });
    }

    const copyTpl = trigger.getAttribute('copy');
    if (copyTpl !== null) {
      const payload = copyTpl ? this.#runtime.interpolate(copyTpl) : undefined;
      this.genAction({ type: 'copy', payload, state: this.#runtime.scope });
      return;
    }

    const sendTpl = trigger.getAttribute('send');
    if (sendTpl !== null) {
      const payload = sendTpl ? this.#runtime.interpolate(sendTpl) : undefined;
      this.genAction({ type: 'send', payload, state: this.#runtime.scope });
      return;
    }

    const actionName = trigger.getAttribute('action')?.trim();
    if (actionName) {
      const payloadTpl = trigger.getAttribute('payload');
      const payload = payloadTpl !== null ? this.#runtime.interpolate(payloadTpl) : undefined;
      this.genAction({ type: actionName, payload, state: this.#runtime.scope });
    }
  };

  @template()
  #render = () => html`
    <div
      class="canvas"
      ${this.#canvasRef}
      @input=${this.#onControlChange}
      @change=${this.#onControlChange}
      @clear=${this.#onControlChange}
      @click=${this.#onClick}
      @submit=${(e: Event) => e.preventDefault()}
    >
      <slot v-if=${!this.hasAttribute('source')}></slot>
    </div>
  `;
}
