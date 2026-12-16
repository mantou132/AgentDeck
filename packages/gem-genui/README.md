# `@mantou/gem-genui`

Streaming Generative UI runtime and `@mantou/tap-ui` HTML adapters built on [Gem](https://gemjs.org) custom elements.

- **Stream-first**: renders HTML incrementally as tokens arrive — no code fence, no waiting for a block to close, no rebuilding existing controls on each chunk.
- **Zero `<script>`, zero sandbox**: strips `<script>`, `<iframe>`, and `on*` handlers automatically; state comes directly from controls (`name="..."`) and `<gen-var>`, with standard `{{ expr }}` interpolation evaluated by a small pure expression engine.
- **Layered for reuse**: use `@mantou/gem-genui/core` with your own custom elements, or import `@mantou/gem-genui` (includes Tap UI adapters and layout primitives) out of the box.

## Install

```bash
pnpm add @mantou/gem-genui @mantou/gem @mantou/tap-ui
```

## Quick Start

Put `<gen-surface>` directly in HTML or Markdown — children stream and upgrade natively:

```ts
import '@mantou/gem-genui';

document.addEventListener('gen-action', (event) => {
  const { type, payload, state } = (event as CustomEvent).detail;
  console.log('User action:', type, payload, state);
});
```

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

You can also pass raw streaming HTML strings via the `source` attribute (`<gen-surface source="..." streaming></gen-surface>`).

## Subpath Exports

| Entry                      | Contents                                                                                                                                                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@mantou/gem-genui`        | Full bundle: `core` + `tap` + `prompt`                                                                                                                                                                                                                      |
| `@mantou/gem-genui/core`   | `<gen-surface>`, `<gen-var>`, `GenRuntime`, `evaluateExpr`, `interpolate`, `patchChildren`, `stripIncompleteTail` (UI-library agnostic)                                                                                                                     |
| `@mantou/gem-genui/tap`    | Layout containers (`<gen-card>`, `<gen-stack>`, `<gen-row>`, `<gen-grid>`, `<gen-spacer>`, `<gen-list>`, `<gen-stat>`) + HTML-friendly Tap UI adapters (`<gen-segmented>`, `<gen-select>`, `<gen-radio-group>`, `<gen-checkbox-group>`) + Tap UI primitives |
| `@mantou/gem-genui/prompt` | `GENUI_ELEMENTS` (generated via `gem-analyzer`), `fromElementDetails()`, and `generateGenUIPrompt()` for LLM system prompts                                                                                                                                 |

### Generating Prompts for Your Own Gem Elements

```ts
import { Analyzer } from 'gem-analyzer';
import { fromElementDetails, generateGenUIPrompt } from '@mantou/gem-genui/prompt';

const analyzer = new Analyzer();
const { elements } = analyzer.analyze('src/my-elements.ts');
analyzer.close();

const systemPrompt = generateGenUIPrompt({ elements: fromElementDetails(elements) });
```
