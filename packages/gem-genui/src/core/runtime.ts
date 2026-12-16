import { evaluateExpr, evaluateSingleMustache, interpolate, type Scope } from './expr.js';

export type GenActionDetail = {
  type: string;
  payload?: unknown;
  state: Scope;
};

export type GenChangeDetail = {
  state: Scope;
};

/** Parse a literal HTML attribute value into boolean / number / JSON / string. */
export function parseLiteralValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (trimmed !== '' && !Number.isNaN(Number(trimmed))) return Number(trimmed);
  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function splitStatements(input: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === ';') {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

/**
 * Pure reactive state + computed + action engine for `<gen-surface>`.
 * State is derived directly from controls (`name="..."`) and `<gen-var>` elements —
 * no separate `<gen-logic>` JSON block needed.
 */
export class GenRuntime {
  #initialState: Scope = {};
  #state: Scope = {};
  #computedDefs: Record<string, string> = {};
  #touched = new Set<string>();
  #computed: Scope = {};

  get touched(): ReadonlySet<string> {
    return this.#touched;
  }

  /** Snapshot of base user/control state (excluding derived `<gen-var expr>` values). */
  get state(): Scope {
    return { ...this.#state };
  }

  /** Merged snapshot of base state and computed values for expression evaluation. */
  get scope(): Scope {
    return { ...this.#state, ...this.#computed };
  }

  /** Seed an initial value from a control or `<gen-var value="...">` without overwriting user edits. */
  seedState(name: string, value: unknown): void {
    if (!Object.hasOwn(this.#initialState, name)) {
      this.#initialState[name] = value;
    }
    if (!this.#touched.has(name) && !Object.hasOwn(this.#state, name)) {
      this.#state[name] = value;
      this.#recompute();
    }
  }

  /** Register derived `<gen-var name="..." expr="...">` definitions and recompute. */
  setComputed(defs: Record<string, string>): void {
    this.#computedDefs = { ...defs };
    this.#recompute();
  }

  /** Record a user interaction on a bound control or `set="..."` mutation. */
  setUserValue(name: string, value: unknown): void {
    this.#touched.add(name);
    this.#state[name] = value;
    this.#recompute();
  }

  /** Restore previously persisted state values without being overwritten by initial seeds. */
  hydrate(saved: Scope): void {
    let changed = false;
    for (const [name, value] of Object.entries(saved)) {
      if (!name) continue;
      this.#touched.add(name);
      this.#state[name] = value;
      changed = true;
    }
    if (changed) this.#recompute();
  }

  /** Reset all state keys back to their discovered initial values. */
  reset(): void {
    this.#touched.clear();
    this.#state = { ...this.#initialState };
    this.#recompute();
  }

  /** Evaluate an expression against the current merged state + computed scope. */
  eval(expr: string): unknown {
    return evaluateExpr(expr, this.scope);
  }

  /** Evaluate a single `{{ expr }}` if exact, otherwise interpolate all `{{ expr }}` spans. */
  evalTemplateValue(template: string): unknown {
    const single = evaluateSingleMustache(template, this.scope);
    return single.matched ? single.value : interpolate(template, this.scope);
  }

  /** Replace all `{{ expr }}` spans in a template string. */
  interpolate(template: string): string {
    return interpolate(template, this.scope);
  }

  /**
   * Execute inline assignment statements from `set="seats = min(50, seats + 1); yearly = !yearly"`.
   */
  runSet(statement: string): void {
    for (const part of splitStatements(statement)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0 || trimmed[eq + 1] === '=') continue;
      const key = trimmed.slice(0, eq).trim();
      const expr = trimmed.slice(eq + 1).trim();
      if (!key || !expr || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) continue;
      this.setUserValue(key, this.eval(expr));
    }
  }

  #recompute(): void {
    const computed: Scope = {};
    const entries = Object.entries(this.#computedDefs);
    const passes = Math.min(3, Math.max(1, entries.length));
    for (let pass = 0; pass < passes; pass++) {
      for (const [key, expr] of entries) {
        try {
          computed[key] = evaluateExpr(expr, { ...this.#state, ...computed });
        } catch {
          // Wait for remaining dependencies during streaming.
        }
      }
    }
    this.#computed = computed;
  }
}
