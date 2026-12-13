---
name: widget
description: Embed a small interactive widget directly in your reply. Use when the answer is better explored than read — calculators, configurators, what-if sliders, sortable or filterable comparisons, checklists, quizzes, step-by-step walkthroughs, or a few clickable options that send the user's choice back to you (小组件 / 交互卡片 / 计算器 / 对比工具 / 选项卡); write declarative HTML wrapped in `<gen-surface>...</gen-surface>` directly in Markdown using Gem/Tap UI custom elements and `{{ expr }}` interpolation (no `<script>`, no code fence). Not for full multi-screen tools or games (use `agentdeck-app`), plain charts (use `agentdeck-chart`), maps (`agentdeck-map`) or web pages you built in the project (`agentdeck-preview`).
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
- **Interpolation**: write `{{ expr }}` in any text or attribute (`value="${{ total }}/mo"`, `tone="{{ delta >= 0 ? 'positive' : 'negative' }}"`, `disabled="{{ seats <= 1 }}"`).
- **Visibility**: `show="expr"` or `hide="expr"`.
- **Click actions**:
  - `set="seats = min(50, seats + 1)"` (use `;` for multiple assignments) or `reset`
  - `send="Set up {{ seats }} seats"` sends the interpolated text back to the conversation as the user's next message (only works from a user click on the latest reply).
- **Expressions** (pure, zero-eval): numbers, strings, arithmetic, comparisons, `? :`, `&&`, `||`, `??`, and helpers `round`, `floor`, `ceil`, `abs`, `min`, `max`, `clamp`, `fixed`, `format`, `len`, `includes`, `join`, `lower`, `upper`, `trim`.

## Components

{{GENUI_COMPONENTS}}

## Mobile layout & rules

- Design for ~320px inner width: default to vertical `<gen-stack>` / `<gen-card>`, keep `<gen-segmented>` to 2–4 very short labels, and avoid wide multi-column tables.
- Keep data inline and offline-friendly (no remote images or external fetches).
- Keep it focused: one small interactive tool per block, usually under 100 lines.
- Write a sentence of context before `<gen-surface>` and do not repeat its content in prose afterwards.
