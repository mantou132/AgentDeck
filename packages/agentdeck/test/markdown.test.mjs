import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/markdown.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
});
const exports = {};
class MockRenderer {}
class MockCSSStyleSheet {
  replaceSync() {}
}
const mockProxy = new Proxy({}, { get: () => '' });

vm.runInNewContext(outputText, {
  exports,
  require: () => ({
    Renderer: MockRenderer,
    agentDeckTheme: mockProxy,
    isSmallTextFile: () => true,
  }),
  RegExp,
  CSSStyleSheet: MockCSSStyleSheet,
  globalThis: {},
});

const isCodeBlockClosed = exports.isCodeBlockClosed;

test('isCodeBlockClosed: identifies closed fenced code blocks correctly', () => {
  assert.equal(isCodeBlockClosed('```js\nconst a = 1;\n```'), true);
  assert.equal(isCodeBlockClosed('```js\nconst a = 1;\n```\n'), true);
  assert.equal(isCodeBlockClosed('```js\nconst a = 1;\n   ```'), true);
  assert.equal(isCodeBlockClosed('~~~python\nprint(1)\n~~~'), true);
  assert.equal(isCodeBlockClosed('````md\n```\n````'), true);
  assert.equal(isCodeBlockClosed('    indented code block'), true);
});

test('isCodeBlockClosed: identifies unclosed code blocks correctly', () => {
  assert.equal(isCodeBlockClosed('```js'), false);
  assert.equal(isCodeBlockClosed('```js\n'), false);
  assert.equal(isCodeBlockClosed('```js\nconst a = 1;'), false);
  assert.equal(isCodeBlockClosed('```js\nconst a = 1;\n'), false);
  assert.equal(isCodeBlockClosed('```js\nconst a = 1;\n``'), false);
  assert.equal(isCodeBlockClosed('````md\n```\n'), false);
  assert.equal(isCodeBlockClosed('~~~python\nprint(1)\n~'), false);
});

test('closed agentdeck-chart blocks render as charts with the JSON in an escaped attribute', () => {
  const { code } = exports.markdownExtensions()[0].renderer;
  const text = '{"style":"bar","series":[{"values":[1]}]}';
  assert.equal(
    code.call({}, { text, lang: 'agentdeck-chart', raw: `\`\`\`agentdeck-chart\n${text}\n\`\`\`` }),
    '<deck-chart source="{&quot;style&quot;:&quot;bar&quot;,&quot;series&quot;:[{&quot;values&quot;:[1]}]}"></deck-chart>',
  );
  const streaming = code.call({}, { text, lang: 'agentdeck-chart', raw: `\`\`\`agentdeck-chart\n${text}` });
  assert.doesNotMatch(streaming, /<deck-chart/);
});

test('agentdeck-speech comments are hidden, even while unclosed', () => {
  const { html } = exports.markdownExtensions()[0].renderer;
  assert.equal(html.call({}, { text: '<!-- agentdeck-speech\nTests pass now.\n-->' }), '');
  assert.equal(html.call({}, { text: '<!-- agentdeck-speech\nTests pass' }), '');
});

test('gen-surface blocks stream inline HTML intact across blank lines and strip incomplete trailing tags', () => {
  const genSurface = exports.markdownExtensions()[0].extensions.find((ext) => ext.name === 'genSurfaceBlock');
  const closedInput =
    '<gen-surface>\n<gen-card>Hi</gen-card>\n\n<gen-var name="x" value="1"></gen-var>\n</gen-surface>\n';
  const closedToken = genSurface.tokenizer(closedInput);
  assert.equal(closedToken.raw, closedInput);
  assert.equal(genSurface.renderer(closedToken), `${closedInput}\n`);

  const streamingInput = '<gen-surface>\n<gen-card><tap-slider name="seats" min="1';
  const streamingToken = genSurface.tokenizer(streamingInput);
  assert.equal(streamingToken.text, '<gen-surface>\n<gen-card></gen-surface>');
});

test('inline LaTeX does not match currency amounts whose closing $ precedes a digit', () => {
  const inlineLatex = exports.markdownExtensions()[0].extensions.find((ext) => ext.name === 'latexInline');
  assert.equal(inlineLatex.tokenizer('$0.08/秒 (1080p) → 一条8秒约 **$0.64**'), undefined);
  assert.equal(inlineLatex.tokenizer('$0.40/秒 (720p/1080p) → 一条8秒约 **$3.20**'), undefined);
  assert.deepEqual(
    { ...inlineLatex.tokenizer('$E = mc^2$，其中') },
    {
      type: 'latexInline',
      raw: '$E = mc^2$',
      text: 'E = mc^2',
    },
  );
  assert.deepEqual(
    { ...inlineLatex.tokenizer('$1 + 1 = 2$') },
    {
      type: 'latexInline',
      raw: '$1 + 1 = 2$',
      text: '1 + 1 = 2',
    },
  );
});
