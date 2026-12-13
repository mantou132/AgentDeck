import type { EChartsOption } from '@gem-bind/echarts';
import { agentDeckTheme } from 'src/styles/theme';

type OptionRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is OptionRecord => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const toList = (v: unknown): OptionRecord[] => (Array.isArray(v) ? v.filter(isRecord) : isRecord(v) ? [v] : []);

const ensureMinPx = (value: unknown, min: number): unknown => {
  if (value === undefined) return min;
  if (typeof value === 'number') return Math.max(value, min);
  return value;
};

/**
 * ECharts components (`title`, `legend`, `grid`) do not avoid each other by default.
 * Normalize common mobile layout collisions while respecting explicit user/model layouts.
 */
const normalizeOption = (option: EChartsOption): EChartsOption => {
  const raw = option as OptionRecord;
  const next: OptionRecord = { ...raw, backgroundColor: 'transparent' };

  const titles = toList(raw.title).filter((t) => t.show !== false && (t.text || t.subtext));
  const topTitle = titles.find((t) => t.bottom === undefined);

  let legendAtTop = false;
  let legendAtBottom = false;
  if (isRecord(raw.legend) && raw.legend.show !== false) {
    const legend: OptionRecord = { type: 'scroll', ...raw.legend };
    if (legend.top === undefined && legend.bottom === undefined) {
      legend.bottom = 0;
    }
    legendAtTop = legend.top !== undefined && legend.bottom === undefined;
    legendAtBottom = legend.bottom !== undefined && legend.top === undefined;
    next.legend = legend;
  } else if (Array.isArray(raw.legend)) {
    for (const l of toList(raw.legend)) {
      if (l.show === false) continue;
      if (l.top !== undefined && l.bottom === undefined) legendAtTop = true;
      if (l.bottom !== undefined && l.top === undefined) legendAtBottom = true;
    }
  }

  const hasCartesian = raw.xAxis !== undefined || raw.yAxis !== undefined;
  if (hasCartesian && !Array.isArray(raw.grid)) {
    const grid: OptionRecord = isRecord(raw.grid) ? { ...raw.grid } : {};
    if (grid.containLabel === undefined) grid.containLabel = true;
    if (grid.left === undefined) grid.left = 12;
    if (grid.right === undefined) grid.right = 16;

    const hasYAxisName = toList(raw.yAxis).some((a) => Boolean(a.name));
    let minTop = 16;
    if (topTitle) minTop += topTitle.subtext ? 48 : 28;
    if (legendAtTop) minTop += 32;
    if (hasYAxisName) minTop += 24;
    grid.top = ensureMinPx(grid.top, minTop);

    const minBottom = legendAtBottom ? 40 : 12;
    grid.bottom = ensureMinPx(grid.bottom, minBottom);

    next.grid = grid;
  }

  const addHideOverlap = (axis: unknown): unknown => {
    if (!isRecord(axis)) return axis;
    const axisLabel = isRecord(axis.axisLabel) ? axis.axisLabel : {};
    if (axisLabel.hideOverlap !== undefined) return axis;
    return { ...axis, axisLabel: { ...axisLabel, hideOverlap: true } };
  };
  if (Array.isArray(raw.xAxis)) {
    next.xAxis = raw.xAxis.map(addHideOverlap);
  } else if (isRecord(raw.xAxis)) {
    next.xAxis = addHideOverlap(raw.xAxis);
  }

  return next as EChartsOption;
};

/** Body of an `agentdeck-chart` fenced block: an ECharts option, as taught by the host's chart skill. */
const parseOption = (source: string): EChartsOption | undefined => {
  try {
    const option = JSON.parse(source);
    if (isRecord(option)) return normalizeOption(option as EChartsOption);
  } catch {}
};

const style = css`
  :host {
    display: block;
    box-sizing: border-box;
    padding: 0.75rem;
  }
  gem-bind-echarts {
    height: 300px;
  }
  pre {
    margin: 0;
    overflow: auto;
    font-family: ${agentDeckTheme.codeFont};
    font-size: ${agentDeckTheme.fontSizeXs};
  }
`;

@customElement('deck-chart')
@adoptedStyle(style)
@shadow()
export class DeckChartElement extends GemElement {
  @attribute source: string;

  #state = createState({ loaded: false });

  @memo((i) => [i.source])
  get #option() {
    return parseOption(this.source);
  }

  // ECharts is large, so it loads only once a chart appears.
  @mounted()
  #load = async () => {
    await import('@gem-bind/echarts');
    this.#state({ loaded: true });
  };

  @template()
  #render = () => {
    const option = this.#option;
    // Invalid JSON stays readable as the original block.
    if (!option) return html`<pre>${this.source}</pre>`;
    return html`<gem-bind-echarts v-if=${this.#state.loaded} .option=${option}></gem-bind-echarts>`;
  };
}
