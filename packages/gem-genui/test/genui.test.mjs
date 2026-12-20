import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { transformSync } from '@swc/core';

function loadTs(relPath, extraRequire = {}) {
  const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const { code: outputText } = transformSync(source, {
    jsc: { parser: { syntax: 'typescript', decorators: true }, target: 'es2022' },
    module: { type: 'commonjs' },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: (id) => {
      if (extraRequire[id]) return extraRequire[id];
      throw new Error(`Unexpected require: ${id}`);
    },
    Map,
    Set,
    RegExp,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
    JSON,
    Error,
  });
  return exports;
}

const exprMod = loadTs('../src/core/expr.ts');
const patchMod = loadTs('../src/core/patch.ts');
const runtimeMod = loadTs('../src/core/runtime.ts', { './expr.js': exprMod });
const generatedElementsMod = loadTs('../src/prompt/elements.generated.ts');
const promptMod = loadTs('../src/prompt/index.ts', { './elements.generated.js': generatedElementsMod });

test('evaluateExpr & interpolate: arithmetic, ternary, helpers, and {{ expr }}', () => {
  const { evaluateExpr, evaluateSingleMustache, interpolate } = exprMod;
  const scope = { seats: 5, yearly: true, items: ['a', 'b', 'c'], user: { name: 'Alice' } };

  assert.equal(evaluateExpr('seats * (yearly ? 10 : 12)', scope), 50);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: testing currency + mustache interpolation
  assert.equal(interpolate('${{ seats * 12 }}/mo for {{ user.name }}', scope), '$60/mo for Alice');
  assert.deepEqual(JSON.parse(JSON.stringify(evaluateSingleMustache(' {{ seats <= 5 }} ', scope))), {
    matched: true,
    value: true,
  });
  assert.equal(evaluateSingleMustache('Seats: {{ seats }}', scope).matched, false);
  assert.equal(evaluateExpr('len(items) === 3 && includes(items, "b")', scope), true);
  assert.equal(evaluateExpr('clamp(120, 0, 100)', scope), 100);
  assert.equal(evaluateExpr('fixed(12.345, 2)', scope), '12.35');
  assert.equal(evaluateExpr('missing ?? "fallback"', scope), 'fallback');
  assert.equal(evaluateExpr('items[1]', scope), 'b');
  assert.equal(evaluateExpr('10 / 0', scope), 0);
  assert.equal(evaluateExpr('Math.round(12.6) + Math.max(1, seats)', scope), 18);
});

test('evaluateExpr: blocks prototype chain traversal', () => {
  const { evaluateExpr } = exprMod;
  assert.equal(evaluateExpr('__proto__', {}), undefined);
  assert.equal(evaluateExpr('constructor', {}), undefined);
  assert.equal(evaluateExpr('user.__proto__', { user: {} }), undefined);
  assert.equal(evaluateExpr('user["constructor"]', { user: {} }), undefined);
});

test('stripIncompleteTail & isUnsafeUrl: handles streaming tails and blocks dangerous URL schemes', () => {
  const { stripIncompleteTail, isUnsafeUrl } = patchMod;
  assert.equal(stripIncompleteTail('<gen-card><tap-slider name="seats" min="1'), '<gen-card>');
  assert.equal(stripIncompleteTail('<gen-card>Hi<!-- typing'), '<gen-card>Hi');
  assert.equal(stripIncompleteTail('<gen-card>Done</gen-card>'), '<gen-card>Done</gen-card>');

  assert.equal(isUnsafeUrl('javascript:alert(1)'), true);
  assert.equal(isUnsafeUrl(' \t\nJaVaScRiPt:alert(1)'), true);
  assert.equal(isUnsafeUrl('vbscript:msgbox(1)'), true);
  assert.equal(isUnsafeUrl('data:text/html,<script>alert(1)</script>'), true);
  assert.equal(isUnsafeUrl('https://example.com/a:b'), false);
  assert.equal(isUnsafeUrl('mailto:hi@example.com'), false);
  assert.equal(isUnsafeUrl('/docs/page:1'), false);
  assert.equal(isUnsafeUrl('#section'), false);
});

test('GenRuntime: seeds state, computes <gen-var>, runs set/reset, and preserves touched controls', () => {
  const { GenRuntime, parseLiteralValue } = runtimeMod;
  assert.equal(parseLiteralValue('true'), true);
  assert.equal(parseLiteralValue('42'), 42);
  assert.deepEqual(JSON.parse(JSON.stringify(parseLiteralValue('["a","b"]'))), ['a', 'b']);

  const rt = new GenRuntime();
  rt.seedState('seats', 5);
  rt.seedState('yearly', false);
  rt.setUserValue('seats', 8);
  // Subsequent seed should NOT overwrite user-edited `seats`.
  rt.seedState('seats', 5);

  rt.setComputed({
    unit: 'yearly ? 10 : 12',
    total: 'seats * unit',
  });

  assert.equal(rt.scope.seats, 8);
  assert.equal(rt.scope.total, 96);

  rt.runSet("yearly = !yearly; seats = min(50, seats + 2); note = 'a; b'; seats == 999");
  assert.equal(rt.scope.yearly, true);
  assert.equal(rt.scope.seats, 10);
  assert.equal(rt.scope.note, 'a; b');
  assert.equal(rt.scope.total, 100);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: testing currency + mustache interpolation
  assert.equal(rt.interpolate('Book {{ seats }} seats (${{ total }})'), 'Book 10 seats ($100)');

  rt.reset();
  assert.equal(rt.scope.seats, 5);
  assert.equal(rt.scope.yearly, false);
});

test('generateGenUIPrompt: formats gem-analyzer generated contracts and custom ElementDetails', () => {
  const prompt = promptMod.generateGenUIPrompt();
  assert.match(prompt, /<gen-card>/);
  assert.match(prompt, /<gen-var>/);
  assert.match(prompt, /<tap-slider>/);
  assert.match(prompt, /\{\{ expr \}\}/);
  assert.match(prompt, /:disabled=/);
  assert.match(prompt, /:hidden=/);
  assert.doesNotMatch(prompt, /show="expr"/);
  assert.doesNotMatch(prompt, /hide="expr"/);

  const custom = promptMod.fromElementDetails([
    {
      name: 'my-meter',
      description: 'Custom gauge',
      properties: [
        { attribute: 'value', type: 'number' },
        { attribute: 'compact', type: 'boolean' },
      ],
    },
  ]);
  const customPrompt = promptMod.generateGenUIPrompt({ elements: custom, includeSendAction: false });
  assert.match(customPrompt, /`<my-meter>` \(value: number, compact\): Custom gauge/);
  assert.doesNotMatch(customPrompt, /send="/);
});

test('evaluateExpr: pure sum and count helpers support variadic args and arrays', () => {
  const { evaluateExpr } = exprMod;
  const scope = { a: true, b: false, c: true, nums: [10, 20, 5], flags: [true, false, true, true] };
  assert.equal(evaluateExpr('count(a, b, c)', scope), 2);
  assert.equal(evaluateExpr('count(flags)', scope), 3);
  assert.equal(evaluateExpr('sum(1, 2, 3)', scope), 6);
  assert.equal(evaluateExpr('sum(nums)', scope), 35);
  assert.equal(evaluateExpr('sum(a, b, c)', scope), 2);
});

test('isUnsafeSrcset & hasUnsafeStyleUrl: blocks unsafe schemes in srcset and style', () => {
  const { isUnsafeSrcset, hasUnsafeStyleUrl } = patchMod;
  assert.equal(isUnsafeSrcset('https://example.com/a.png 1x, https://example.com/b.png 2x'), false);
  assert.equal(isUnsafeSrcset('/a.png 1x, javascript:alert(1) 2x'), true);
  assert.equal(isUnsafeSrcset('data:image/svg+xml,<svg/> 1x'), true);

  assert.equal(hasUnsafeStyleUrl('color: red; background: url(https://example.com/bg.png)'), false);
  assert.equal(hasUnsafeStyleUrl("background: url('javascript:alert(1)')"), true);
  assert.equal(hasUnsafeStyleUrl('background-image: URL(data:text/html,<script>)'), true);
});

test('GenRuntime: hydrate restores persisted state without being overwritten by seedState', () => {
  const { GenRuntime } = runtimeMod;
  const rt = new GenRuntime();
  rt.seedState('seats', 5);
  rt.seedState('yearly', false);
  rt.setComputed({ total: 'seats * (yearly ? 10 : 12)' });

  rt.hydrate({ seats: 12, yearly: true });
  // Subsequent streaming seedState must not clobber hydrated values.
  rt.seedState('seats', 5);
  rt.seedState('yearly', false);

  assert.deepEqual(JSON.parse(JSON.stringify(rt.state)), { seats: 12, yearly: true });
  assert.equal(rt.scope.total, 120);
});

test('sanitizeFragment & patchChildren: strips :on* handlers and preserves :attr-managed live attributes', () => {
  const { sanitizeFragment, patchChildren } = patchMod;

  class MiniEl {
    nodeType = 1;
    #attrs = new Map();
    children = [];
    childNodes = [];
    parentNode = null;
    constructor(tagName, attrs = {}) {
      this.tagName = tagName.toUpperCase();
      for (const [k, v] of Object.entries(attrs)) this.#attrs.set(k, v);
    }
    get attributes() {
      return [...this.#attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    getAttribute(k) {
      return this.#attrs.has(k) ? this.#attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this.#attrs.has(k);
    }
    setAttribute(k, v) {
      this.#attrs.set(k, String(v));
    }
    removeAttribute(k) {
      this.#attrs.delete(k);
    }
    appendChild(child) {
      child.parentNode = this;
      this.childNodes.push(child);
      if (child.nodeType === 1) this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
      if (child.nodeType === 1) this.children = this.childNodes.filter((n) => n.nodeType === 1);
      return child;
    }
    cloneNode() {
      const c = new MiniEl(this.tagName, Object.fromEntries(this.#attrs));
      for (const ch of this.childNodes) c.appendChild(ch.cloneNode(true));
      return c;
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this);
      this.parentNode.children = this.parentNode.children.filter((n) => n !== this);
      this.parentNode = null;
    }
  }

  const root = new MiniEl('div');
  const btn = new MiniEl('tap-button', { ':onclick': 'alert(1)', ':disabled': 'n == 0', disabled: '' });
  root.appendChild(btn);
  sanitizeFragment(root);
  assert.equal(btn.hasAttribute(':onclick'), false);
  assert.equal(btn.hasAttribute(':disabled'), true);

  const nextRoot = new MiniEl('div');
  nextRoot.appendChild(new MiniEl('tap-button', { ':disabled': 'n == 0' }));
  patchChildren(root, nextRoot);
  // Live `disabled` managed by `:disabled` must not be stripped during streaming patch.
  assert.equal(btn.hasAttribute('disabled'), true);
});

test('GenSurfaceElement: :disabled, :hidden, and :value work in Light DOM even after GemElement attribute upgrade', () => {
  class FakeNode {
    parentNode = null;
    childNodes = [];
    children = [];
    #attrs = new Map();
    constructor(tagName, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      for (const [k, v] of Object.entries(attrs)) this.#attrs.set(k, v);
    }
    get attributes() {
      return [...this.#attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    getAttribute(k) {
      return this.#attrs.has(k) ? this.#attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this.#attrs.has(k);
    }
    setAttribute(k, v) {
      this.#attrs.set(k, String(v));
      if (this.tagName === 'TAP-BUTTON' && k === 'disabled') {
        this.disabled = true;
        this.#attrs.set('disabled', '');
      }
      if (this.tagName === 'TAP-ROLLING-NUMBER' && k === 'value') {
        const num = Number(v);
        if (Number.isNaN(num)) this.#attrs.delete('value');
        else this.value = num;
      }
    }
    removeAttribute(k) {
      this.#attrs.delete(k);
      if (this.tagName === 'TAP-BUTTON' && k === 'disabled') this.disabled = false;
    }
    toggleAttribute(k, force) {
      const next = force === undefined ? !this.hasAttribute(k) : Boolean(force);
      if (next) this.setAttribute(k, '');
      else this.removeAttribute(k);
      return next;
    }
    appendChild(child) {
      child.parentNode = this;
      this.childNodes.push(child);
      if (child.nodeType === 1) this.children.push(child);
      return child;
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const el of node.children) {
          const tag = el.tagName.toLowerCase();
          if (
            selector === '*' ||
            (selector === 'gen-var[name]' && tag === 'gen-var' && el.hasAttribute('name')) ||
            (selector === '[name]:not(gen-var)' && tag !== 'gen-var' && el.hasAttribute('name'))
          ) {
            out.push(el);
          }
          walk(el);
        }
      };
      walk(this);
      return out;
    }
  }

  class FakeText {
    nodeType = 3;
    parentNode = null;
    constructor(val) {
      this.nodeValue = val;
    }
  }

  const mountedHooks = [];
  const noopDec = () => () => {};
  const fakeGem = {
    GemElement: class extends FakeNode {
      constructor() {
        super('gen-surface');
      }
    },
    adoptedStyle: noopDec,
    attribute: () => () => undefined,
    boolattribute: () => () => false,
    createRef: () => ({ value: undefined }),
    css: () => ({}),
    customElement: noopDec,
    effect: noopDec,
    globalemitter: () => () => () => {},
    html: () => ({}),
    mounted: () => () => (fn) => {
      mountedHooks.push(fn);
      return fn;
    },
    shadow: noopDec,
    template: noopDec,
  };

  const source = readFileSync(new URL('../src/core/surface.ts', import.meta.url), 'utf8');
  const { code } = transformSync(source, {
    jsc: {
      parser: { syntax: 'typescript', decorators: true },
      transform: { decoratorVersion: '2022-03' },
      target: 'es2022',
    },
    module: { type: 'commonjs' },
  });
  const surfaceExports = {};
  const deps = {
    '@mantou/gem': fakeGem,
    './expr.js': exprMod,
    './patch.js': patchMod,
    './runtime.js': runtimeMod,
  };
  vm.runInNewContext(code, {
    exports: surfaceExports,
    require: (id) => deps[id],
    Element: FakeNode,
    Document: class {},
    ShadowRoot: class {},
    CustomEvent: class {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
    NodeFilter: { SHOW_TEXT: 4 },
    document: {
      activeElement: null,
      createTreeWalker(root) {
        const texts = [];
        const walk = (n) => {
          for (const ch of n.childNodes) {
            if (ch.nodeType === 3) texts.push(ch);
            else walk(ch);
          }
        };
        walk(root);
        let i = 0;
        return { nextNode: () => texts[i++] ?? null };
      },
    },
    WeakMap,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
    JSON,
    Error,
  });

  const surface = new surfaceExports.GenSurfaceElement();
  const actions = [];
  surface.genAction = (detail) => actions.push(detail);
  surface.genChange = () => {};
  surface.genReady = () => {};

  const e1 = new FakeNode('tap-checkbox', { name: 'e1', checked: '' });
  const e2 = new FakeNode('tap-checkbox', { name: 'e2', checked: '' });
  const e3 = new FakeNode('tap-checkbox', { name: 'e3' });
  const vN = new FakeNode('gen-var', { name: 'n', expr: '(e1 ? 1 : 0) + (e2 ? 1 : 0) + (e3 ? 1 : 0)' });
  const vPicked = new FakeNode('gen-var', { name: 'picked', expr: 'e1 ? "Job1" : "Job2"' });
  const num = new FakeNode('tap-rolling-number', { ':value': 'n' });
  const hint = new FakeNode('span', { ':hidden': 'n > 0' });
  const btn = new FakeNode('tap-button', {
    type: 'solid',
    ':disabled': 'n == 0',
    send: 'Apply {{ picked }} ({{ n }})',
  });
  const btnText = new FakeText('Submit {{ n }}');
  btn.appendChild(btnText);

  for (const child of [e1, e2, e3, vN, vPicked, num, hint, btn]) surface.appendChild(child);

  // Trigger real @mounted #watchLightDom Light DOM sync.
  for (const run of mountedHooks) run();

  // Initial state: n == 2 -> button enabled, hint hidden, rolling-number value == "2".
  assert.equal(btn.hasAttribute('disabled'), false);
  assert.equal(btn.disabled, false);
  assert.equal(hint.hasAttribute('hidden'), true);
  assert.equal(num.getAttribute('value'), '2');
  assert.equal(btnText.nodeValue, 'Submit 2');

  // Uncheck both -> n == 0 -> button disabled, hint visible, value == "0".
  surface.hydrate({ e1: false, e2: false, e3: false });
  assert.equal(btn.hasAttribute('disabled'), true);
  assert.equal(btn.disabled, true);
  assert.equal(hint.hasAttribute('hidden'), false);
  assert.equal(num.getAttribute('value'), '0');
  assert.equal(btnText.nodeValue, 'Submit 0');

  // Check e1 again -> n == 1 -> button re-enabled, hint hidden, value == "1".
  surface.hydrate({ e1: true, e2: false, e3: false });
  assert.equal(btn.hasAttribute('disabled'), false);
  assert.equal(btn.disabled, false);
  assert.equal(hint.hasAttribute('hidden'), true);
  assert.equal(num.getAttribute('value'), '1');
  assert.equal(btnText.nodeValue, 'Submit 1');
});
