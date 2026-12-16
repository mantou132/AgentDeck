/**
 * Zero-eval expression evaluator for declarative Generative UI bindings and computed values.
 * Supports literals, template strings, identifiers, member/index access, unary/binary/ternary
 * operators, array/object literals, and a small set of pure helper functions.
 */

export type Scope = Record<string, unknown>;

type TokenType = 'num' | 'str' | 'tpl' | 'id' | 'op' | 'punc' | 'eof';

type Token = {
  type: TokenType;
  value: string;
};

const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const SAFE_MATH = Object.freeze({
  round: (n: unknown) => Math.round(Number(n) || 0),
  floor: (n: unknown) => Math.floor(Number(n) || 0),
  ceil: (n: unknown) => Math.ceil(Number(n) || 0),
  abs: (n: unknown) => Math.abs(Number(n) || 0),
  min: (...args: unknown[]) => Math.min(...args.map((v) => Number(v))),
  max: (...args: unknown[]) => Math.max(...args.map((v) => Number(v))),
  pow: (a: unknown, b: unknown) => Number(a) ** Number(b),
  sqrt: (n: unknown) => Math.sqrt(Number(n) || 0),
  trunc: (n: unknown) => Math.trunc(Number(n) || 0),
  PI: Math.PI,
});

const BUILTIN_FNS: Record<string, (...args: unknown[]) => unknown> = {
  round: (n, digits = 0) => {
    const num = Number(n);
    if (!Number.isFinite(num)) return 0;
    const factor = 10 ** Math.max(0, Math.min(10, Number(digits) || 0));
    return Math.round(num * factor) / factor;
  },
  floor: (n) => Math.floor(Number(n) || 0),
  ceil: (n) => Math.ceil(Number(n) || 0),
  abs: (n) => Math.abs(Number(n) || 0),
  min: (...args) => Math.min(...args.map((v) => Number(v))),
  max: (...args) => Math.max(...args.map((v) => Number(v))),
  clamp: (n, lo, hi) => Math.min(Number(hi), Math.max(Number(lo), Number(n))),
  fixed: (n, digits = 2) => {
    const num = Number(n);
    const d = Math.max(0, Math.min(10, Number(digits) || 0));
    return Number.isFinite(num) ? num.toFixed(d) : (0).toFixed(d);
  },
  number: (v, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : Number(fallback);
  },
  string: (v) => (v == null ? '' : String(v)),
  bool: (v) => Boolean(v),
  len: (v) => {
    if (Array.isArray(v) || typeof v === 'string') return v.length;
    if (v && typeof v === 'object') return Object.keys(v).length;
    return 0;
  },
  includes: (target, item) => {
    if (Array.isArray(target)) return target.includes(item);
    if (typeof target === 'string') return target.includes(String(item ?? ''));
    return false;
  },
  join: (arr, sep = ', ') => (Array.isArray(arr) ? arr.join(String(sep)) : ''),
  lower: (v) => String(v ?? '').toLowerCase(),
  upper: (v) => String(v ?? '').toUpperCase(),
  trim: (v) => String(v ?? '').trim(),
  format: (n, digits) => {
    const num = Number(n);
    if (!Number.isFinite(num)) return '0';
    if (typeof digits === 'number') {
      return num.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    }
    return num.toLocaleString();
  },
  sum: (...args) => {
    let total = 0;
    for (const arg of args) {
      if (Array.isArray(arg)) {
        for (const item of arg) {
          const n = Number(item);
          if (Number.isFinite(n)) total += n;
        }
      } else {
        const n = Number(arg);
        if (Number.isFinite(n)) total += n;
      }
    }
    return total;
  },
  count: (...args) => {
    let total = 0;
    for (const arg of args) {
      if (Array.isArray(arg)) {
        for (const item of arg) {
          if (item) total++;
        }
      } else if (arg) {
        total++;
      }
    }
    return total;
  },
};

const BUILTINS: Record<string, unknown> = {
  ...BUILTIN_FNS,
  Math: SAFE_MATH,
};

const MULTI_OPS = ['===', '!==', '<=', '>=', '==', '!=', '&&', '||', '??'];
const SINGLE_OPS = new Set(['+', '-', '*', '/', '%', '<', '>', '!']);
const PUNCS = new Set(['(', ')', '[', ']', '{', '}', '.', ',', ':', '?']);

function readEscaped(input: string, index: number): [string, number] {
  const ch = input[index];
  switch (ch) {
    case 'n':
      return ['\n', index + 1];
    case 'r':
      return ['\r', index + 1];
    case 't':
      return ['\t', index + 1];
    case '\\':
      return ['\\', index + 1];
    case "'":
      return ["'", index + 1];
    case '"':
      return ['"', index + 1];
    case '`':
      return ['`', index + 1];
    default:
      return [ch ?? '', index + 1];
  }
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // Number literal
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(input[i + 1] ?? ''))) {
      const start = i;
      while (i < input.length && /[0-9.]/.test(input[i])) i++;
      tokens.push({ type: 'num', value: input.slice(start, i) });
      continue;
    }
    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let value = '';
      while (i < input.length && input[i] !== quote) {
        if (input[i] === '\\') {
          const [escaped, next] = readEscaped(input, i + 1);
          value += escaped;
          i = next;
        } else {
          value += input[i++];
        }
      }
      if (input[i] !== quote) throw new Error(`Unterminated string in expression: ${input}`);
      i++;
      tokens.push({ type: 'str', value });
      continue;
    }
    // Template literal (raw body kept for recursive interpolation during evaluation)
    if (ch === '`') {
      i++;
      let raw = '';
      let depth = 0;
      while (i < input.length) {
        if (input[i] === '\\' && depth === 0) {
          raw += input[i] + (input[i + 1] ?? '');
          i += 2;
          continue;
        }
        if (input[i] === '$' && input[i + 1] === '{') {
          depth++;
          raw += '${';
          i += 2;
          continue;
        }
        if (input[i] === '}' && depth > 0) {
          depth--;
          raw += '}';
          i++;
          continue;
        }
        if (input[i] === '`' && depth === 0) {
          i++;
          tokens.push({ type: 'tpl', value: raw });
          raw = '\0';
          break;
        }
        raw += input[i++];
      }
      if (raw !== '\0') throw new Error(`Unterminated template literal in expression: ${input}`);
      continue;
    }
    // Multi-char operators
    const multi = MULTI_OPS.find((op) => input.startsWith(op, i));
    if (multi) {
      tokens.push({ type: 'op', value: multi });
      i += multi.length;
      continue;
    }
    if (SINGLE_OPS.has(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (PUNCS.has(ch)) {
      tokens.push({ type: 'punc', value: ch });
      i++;
      continue;
    }
    // Identifier
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < input.length && /[A-Za-z0-9_$]/.test(input[i])) i++;
      tokens.push({ type: 'id', value: input.slice(start, i) });
      continue;
    }
    throw new Error(`Unexpected character "${ch}" in expression: ${input}`);
  }
  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

class Parser {
  #tokens: Token[];
  #pos = 0;
  #scope: Scope;

  constructor(tokens: Token[], scope: Scope) {
    this.#tokens = tokens;
    this.#scope = scope;
  }

  #peek(): Token {
    return this.#tokens[this.#pos];
  }

  #consume(expected?: string): Token {
    const token = this.#tokens[this.#pos];
    if (expected && token.value !== expected) {
      throw new Error(`Expected "${expected}" but got "${token.value || token.type}"`);
    }
    this.#pos++;
    return token;
  }

  #match(type: TokenType, value?: string): boolean {
    const token = this.#peek();
    if (token.type !== type) return false;
    if (value !== undefined && token.value !== value) return false;
    this.#pos++;
    return true;
  }

  parse(): unknown {
    const value = this.#parseTernary();
    if (this.#peek().type !== 'eof') {
      throw new Error(`Unexpected token "${this.#peek().value}"`);
    }
    return value;
  }

  #parseTernary(): unknown {
    const cond = this.#parseNullish();
    if (this.#match('punc', '?')) {
      const truthy = this.#parseTernary();
      this.#consume(':');
      const falsy = this.#parseTernary();
      return cond ? truthy : falsy;
    }
    return cond;
  }

  #parseNullish(): unknown {
    let left = this.#parseOr();
    while (this.#match('op', '??')) {
      const right = this.#parseOr();
      left = left ?? right;
    }
    return left;
  }

  #parseOr(): unknown {
    let left = this.#parseAnd();
    while (this.#match('op', '||')) {
      const right = this.#parseAnd();
      left = left || right;
    }
    return left;
  }

  #parseAnd(): unknown {
    let left = this.#parseEquality();
    while (this.#match('op', '&&')) {
      const right = this.#parseEquality();
      left = left && right;
    }
    return left;
  }

  #parseEquality(): unknown {
    let left = this.#parseCompare();
    while (true) {
      if (this.#match('op', '===')) left = left === this.#parseCompare();
      else if (this.#match('op', '!==')) left = left !== this.#parseCompare();
      // biome-ignore lint/suspicious/noDoubleEquals: intentional support for `==` in expressions
      else if (this.#match('op', '==')) left = left == this.#parseCompare();
      // biome-ignore lint/suspicious/noDoubleEquals: intentional support for `!=` in expressions
      else if (this.#match('op', '!=')) left = left != this.#parseCompare();
      else break;
    }
    return left;
  }

  #parseCompare(): unknown {
    let left = this.#parseAdd();
    while (true) {
      if (this.#match('op', '<')) left = Number(left) < Number(this.#parseAdd());
      else if (this.#match('op', '<=')) left = Number(left) <= Number(this.#parseAdd());
      else if (this.#match('op', '>')) left = Number(left) > Number(this.#parseAdd());
      else if (this.#match('op', '>=')) left = Number(left) >= Number(this.#parseAdd());
      else break;
    }
    return left;
  }

  #parseAdd(): unknown {
    let left = this.#parseMul();
    while (true) {
      if (this.#match('op', '+')) {
        const right = this.#parseMul();
        left =
          typeof left === 'string' || typeof right === 'string'
            ? `${left ?? ''}${right ?? ''}`
            : Number(left) + Number(right);
      } else if (this.#match('op', '-')) {
        left = Number(left) - Number(this.#parseMul());
      } else {
        break;
      }
    }
    return left;
  }

  #parseMul(): unknown {
    let left = this.#parseUnary();
    while (true) {
      if (this.#match('op', '*')) left = Number(left) * Number(this.#parseUnary());
      else if (this.#match('op', '/')) {
        const right = Number(this.#parseUnary());
        left = right === 0 ? 0 : Number(left) / right;
      } else if (this.#match('op', '%')) {
        const right = Number(this.#parseUnary());
        left = right === 0 ? 0 : Number(left) % right;
      } else {
        break;
      }
    }
    return left;
  }

  #parseUnary(): unknown {
    if (this.#match('op', '!')) return !this.#parseUnary();
    if (this.#match('op', '-')) return -Number(this.#parseUnary());
    if (this.#match('op', '+')) return +Number(this.#parseUnary());
    return this.#parsePostfix();
  }

  #parsePostfix(): unknown {
    let value = this.#parsePrimary();
    while (true) {
      if (this.#match('punc', '.')) {
        const prop = this.#consume().value;
        if (BLOCKED_KEYS.has(prop)) return undefined;
        value = value != null && typeof value === 'object' ? (value as Scope)[prop] : undefined;
      } else if (this.#match('punc', '[')) {
        const key = this.#parseTernary();
        this.#consume(']');
        const prop = String(key);
        if (BLOCKED_KEYS.has(prop)) return undefined;
        value = value != null && typeof value === 'object' ? (value as Scope)[prop] : undefined;
      } else if (this.#match('punc', '(')) {
        const args: unknown[] = [];
        if (!this.#match('punc', ')')) {
          do {
            args.push(this.#parseTernary());
          } while (this.#match('punc', ','));
          this.#consume(')');
        }
        if (typeof value !== 'function') {
          throw new Error('Attempted to call a non-function value');
        }
        value = (value as (...a: unknown[]) => unknown)(...args);
      } else {
        break;
      }
    }
    return value;
  }

  #parsePrimary(): unknown {
    const token = this.#peek();
    if (token.type === 'num') {
      this.#consume();
      return Number(token.value);
    }
    if (token.type === 'str') {
      this.#consume();
      return token.value;
    }
    if (token.type === 'tpl') {
      this.#consume();
      return evalTemplate(token.value, this.#scope);
    }
    if (token.type === 'id') {
      this.#consume();
      if (token.value === 'true') return true;
      if (token.value === 'false') return false;
      if (token.value === 'null') return null;
      if (token.value === 'undefined') return undefined;
      if (BLOCKED_KEYS.has(token.value)) return undefined;
      if (Object.hasOwn(this.#scope, token.value)) return this.#scope[token.value];
      if (Object.hasOwn(BUILTINS, token.value)) return BUILTINS[token.value];
      return undefined;
    }
    if (this.#match('punc', '(')) {
      const value = this.#parseTernary();
      this.#consume(')');
      return value;
    }
    if (this.#match('punc', '[')) {
      const items: unknown[] = [];
      if (!this.#match('punc', ']')) {
        do {
          if (this.#peek().value === ']') break;
          items.push(this.#parseTernary());
        } while (this.#match('punc', ','));
        this.#consume(']');
      }
      return items;
    }
    if (this.#match('punc', '{')) {
      const obj: Scope = {};
      if (!this.#match('punc', '}')) {
        do {
          if (this.#peek().value === '}') break;
          const keyToken = this.#consume();
          const key = keyToken.value;
          if (BLOCKED_KEYS.has(key)) throw new Error(`Disallowed key "${key}"`);
          if (this.#match('punc', ':')) {
            obj[key] = this.#parseTernary();
          } else {
            obj[key] = Object.hasOwn(this.#scope, key) ? this.#scope[key] : undefined;
          }
        } while (this.#match('punc', ','));
        this.#consume('}');
      }
      return obj;
    }
    throw new Error(`Unexpected token "${token.value || token.type}"`);
  }
}

function evalTemplate(raw: string, scope: Scope): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '\\') {
      const [escaped, next] = readEscaped(raw, i + 1);
      out += escaped;
      i = next;
      continue;
    }
    if (raw[i] === '$' && raw[i + 1] === '{') {
      i += 2;
      const start = i;
      let depth = 1;
      while (i < raw.length && depth > 0) {
        if (raw[i] === '{') depth++;
        else if (raw[i] === '}') depth--;
        if (depth > 0) i++;
      }
      const expr = raw.slice(start, i);
      i++; // consume closing `}`
      const val = evaluateExpr(expr, scope);
      out += val == null ? '' : String(val);
      continue;
    }
    out += raw[i++];
  }
  return out;
}

const tokenCache = new Map<string, Token[]>();
const MAX_CACHE = 500;

export function evaluateExpr(expression: string, scope: Scope): unknown {
  const trimmed = expression.trim();
  if (!trimmed) return '';
  let tokens = tokenCache.get(trimmed);
  if (!tokens) {
    tokens = tokenize(trimmed);
    if (tokenCache.size >= MAX_CACHE) tokenCache.clear();
    tokenCache.set(trimmed, tokens);
  }
  return new Parser(tokens, scope).parse();
}

const MUSTACHE_RE = /\{\{([\s\S]*?)\}\}/g;

/** Check whether a string contains at least one `{{ expr }}` interpolation. */
export function hasInterpolation(text: string): boolean {
  return text.includes('{{') && text.includes('}}');
}

/**
 * If `text` is a single pure `{{ expr }}` expression (ignoring outer whitespace),
 * evaluate and return its raw typed value (useful for boolean attributes like `disabled="{{ n <= 0 }}"`).
 */
export function evaluateSingleMustache(
  text: string,
  scope: Scope,
): { matched: true; value: unknown } | { matched: false } {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{{') || !trimmed.endsWith('}}')) return { matched: false };
  const inner = trimmed.slice(2, -2);
  if (inner.includes('{{') || inner.includes('}}')) return { matched: false };
  return { matched: true, value: evaluateExpr(inner, scope) };
}

/** Replace all `{{ expr }}` occurrences in `template` with their evaluated string values. */
export function interpolate(template: string, scope: Scope): string {
  return template.replace(MUSTACHE_RE, (_match, rawExpr: string) => {
    try {
      const value = evaluateExpr(rawExpr, scope);
      return value == null ? '' : String(value);
    } catch {
      return '';
    }
  });
}
