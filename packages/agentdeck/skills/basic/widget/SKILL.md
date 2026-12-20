---

name: widget
description: Embed a lightweight interactive inline widget when an answer is better explored than read — calculators, configurators, sliders, filterable comparisons, checklists, quizzes, or clickable options that send the user's choice back (小组件 / 交互卡片 / 计算器 / 选项卡). Not for full apps (app), plain charts (chart), maps (map), or project pages (preview).
---

# Interactive widgets

The user usually reads your replies on a phone (~350px reply width, ~320px inside a `<gen-card>`). Write a `<gen-surface>...</gen-surface>` block **directly in your Markdown reply** (do NOT wrap it in a fenced code block) — it renders **live as it streams**.

**Never write `<script>` tags or inline `on*` attributes** — they are stripped automatically.

```html
<gen-surface>
  <gen-card>
    <gen-row nowrap>
      <span>Seats</span>
      <gen-spacer></gen-spacer>
      <tap-tag>{{ seats }} seats</tap-tag>
    </gen-row>
    <tap-slider name="seats" min="1" max="50" value="5"></tap-slider>
    <gen-row nowrap>
      <span>Annual billing (save 20%)</span>
      <gen-spacer></gen-spacer>
      <tap-switch name="yearly"></tap-switch>
    </gen-row>
    <gen-var name="total" expr="seats * (yearly ? 10 : 12)"></gen-var>
    <gen-stat label="Estimated total" value="${{ total }}/mo"></gen-stat>
    <tap-button send="Set up {{ seats }} seats ({{ yearly ? 'annual' : 'monthly' }})">
      Use {{ seats }} seats
    </tap-button>
  </gen-card>
</gen-surface>
```

## Reactivity & Actions

- **State**: comes directly from controls (`name="key"` with initial `value="..."` or `checked`) or `<gen-var name="step" value="1"></gen-var>`.
- **Derived values**: `<gen-var name="total" expr="seats * 12"></gen-var>` — put it before the elements that read it so streaming never flickers.
- **Interpolation**: write `{{ expr }}` in text or string attributes (`value="${{ total }}/mo"`, `tone="{{ delta >= 0 ? 'positive' : 'negative' }}"`).
- **Bound attributes & visibility**: write `:attr="expr"` (no `{{ }}`) for boolean/numeric attributes and visibility (`:disabled="seats <= 1"`, `:hidden="seats == 0"`, `:value="total"`).
- **Actions**:
  - `set="seats = min(50, seats + 1)"` on a button (on click) or control (on `change`, e.g. a preset `<gen-select>`), using `;` for multiple assignments, or `reset`
  - `copy="{{ command }}"` copies the interpolated text to the clipboard
  - `send="Set up {{ seats }} seats"` sends the interpolated text back to the conversation as the user's next message (only works from a user click on the latest reply).
- **Expressions** (pure, zero-eval): numbers, strings, arithmetic, comparisons, `? :`, `&&`, `||`, `??`, and helpers `round`, `floor`, `ceil`, `abs`, `min`, `max`, `clamp`, `fixed`, `format`, `sum`, `count`, `len`, `includes`, `join`, `lower`, `upper`, `trim`.

## Components

{{GENUI_COMPONENTS}}

## Mobile layout & rules

- Design for ~320px inner width: default to vertical `<gen-stack>` / `<gen-card>`, keep `<gen-segmented>` to 2–4 very short labels, and avoid wide multi-column tables.
- Keep data inline and offline-friendly (no remote images or external fetches).
- Keep it focused: one small interactive tool per block, usually under 100 lines.
- Write a sentence of context before `<gen-surface>` and do not repeat its content in prose afterwards.
