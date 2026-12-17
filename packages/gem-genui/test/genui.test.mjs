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
