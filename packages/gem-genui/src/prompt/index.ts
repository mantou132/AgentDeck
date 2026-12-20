/**
 * Schema-to-Prompt formatter compatible with `gem-analyzer` (`ElementDetail`).
 * Element metadata for built-in components is generated automatically by `scripts/gen-prompt.mjs`
 * rather than hand-written, and external users can pass their own `gem-analyzer` output directly.
 */

import { GENERATED_ELEMENTS } from './elements.generated.js';

export type PromptAttribute = {
  name: string;
  type?: string;
  description?: string;
};

export type PromptElement = {
  name: string;
  description?: string;
  attributes: readonly PromptAttribute[];
  events?: readonly string[];
};

/** Subset of `gem-analyzer`'s `ElementDetail` accepted by `fromElementDetails`. */
export type AnalyzerElementLike = {
  name: string;
  description?: string;
  properties: readonly {
    attribute?: string;
    event?: string;
    type?: string;
    description?: string;
    deprecated?: boolean;
  }[];
};

export type PromptOptions = {
  includeSendAction?: boolean;
  elements?: readonly PromptElement[];
};

/** Convert `gem-analyzer` `ElementDetail[]` directly into `PromptElement[]`. */
export function fromElementDetails(details: readonly AnalyzerElementLike[]): PromptElement[] {
  return details.map((el) => {
    const attributes: PromptAttribute[] = el.properties
      .filter((p) => p.attribute && !p.deprecated)
      .map((p) => ({
        name: p.attribute as string,
        type: p.type
          ?.replace(/\s*\|\s*['"]{2}/g, '')
          .replace(/^StringList<(.+)>$/, '$1')
          .trim(),
        ...(p.description ? { description: p.description } : {}),
      }));
    const events = el.properties.filter((p) => p.event && !p.deprecated).map((p) => p.event as string);
    return {
      name: el.name,
      ...(el.description ? { description: el.description } : {}),
      attributes,
      ...(events.length ? { events } : {}),
    };
  });
}

function formatAttribute(attr: PromptAttribute): string {
  const type = attr.type?.trim();
  if (!type || type === 'boolean') return attr.name;
  if (type === 'string' || type === 'number') return `${attr.name}: ${type}`;
  return `${attr.name}=${type}`;
}

export const GENUI_ELEMENTS: readonly PromptElement[] = GENERATED_ELEMENTS;

/** Format a list of elements into a compact Markdown bullet list for prompts or skill docs. */
export function formatElementsMarkdown(elements: readonly PromptElement[] = GENUI_ELEMENTS): string {
  return elements
    .map((el) => {
      const attrs = el.attributes.length ? ` (${el.attributes.map(formatAttribute).join(', ')})` : '';
      const desc = el.description ? `: ${el.description.replace(/\s+/g, ' ')}` : '';
      return `- \`<${el.name}>\`${attrs}${desc}`;
    })
    .join('\n');
}

/** Format any `PromptElement[]` (including custom `gem-analyzer` results) into an LLM-ready prompt. */
export function generateGenUIPrompt(options: PromptOptions = {}): string {
  const { includeSendAction = true, elements = GENUI_ELEMENTS } = options;
  const lines: string[] = [
    'Write pure HTML wrapped in `<gen-surface>...</gen-surface>` — NO `<script>` tags, NO inline `on*` handlers, NO fenced code block.',
    '',
    '## Components',
    formatElementsMarkdown(elements),
  ];

  lines.push(
    '',
    '## Reactivity & Actions',
    '- State comes directly from controls (`name="key"` with initial `value="..."` or `checked`) or `<gen-var name="key" value="...">`.',
    '- Derived values: `<gen-var name="total" expr="seats * 12"></gen-var>` (place before elements that use it so streaming never flickers).',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal mustache currency example shown to the LLM
    '- Reactive text & string attributes: use `{{ expr }}` in text or string attributes (e.g. `value="${{ total }}/mo"`, `tone="{{ delta >= 0 ? \'positive\' : \'negative\' }}"`).',
    '- Reactive boolean & numeric attributes (including visibility): use `:attr="expr"` without `{{ }}` (e.g. `:disabled="seats <= 1"`, `:hidden="seats == 0"`, `:value="total"`).',
    '- Inline state updates on click or control `change`: `set="seats = min(50, seats + 1)"` (semicolon-separated for multiple) or `reset`.',
    '- Copy text to clipboard on click: `copy="{{ command }}"`.',
  );

  if (includeSendAction) {
    lines.push('- Send choice back to conversation: `send="Set up {{ seats }} seats"`.');
  }

  lines.push(
    '- Expressions support numbers, strings, arithmetic, comparisons, `? :`, `&&`, `||`, `??`, and pure helpers: `round`, `floor`, `ceil`, `abs`, `min`, `max`, `clamp`, `fixed`, `format`, `sum`, `count`, `len`, `includes`, `join`, `lower`, `upper`, `trim`.',
  );

  return lines.join('\n');
}
