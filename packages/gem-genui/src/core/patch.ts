/**
 * Streaming HTML preparation, sanitization (no `<script>`, no inline `on*` handlers),
 * and incremental DOM patching so existing controls keep their state while UI streams in.
 */

const DISALLOWED_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'base', 'meta', 'link']);
const URL_ATTRS = new Set(['href', 'src', 'formaction', 'xlink:href']);

/** Reject dangerous URI schemes (after stripping ASCII control chars and whitespace). */
export function isUnsafeUrl(raw: string): boolean {
  let normalized = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) normalized += raw[i];
  }
  const colon = normalized.indexOf(':');
  if (colon <= 0) return false;
  const scheme = normalized.slice(0, colon).toLowerCase();
  // Relative paths with `:` in query/fragment or path segment are safe.
  if (/[/?#]/.test(scheme)) return false;
  return scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto' && scheme !== 'tel';
}

/** Reject `srcset` attributes containing any candidate with an unsafe URL scheme. */
export function isUnsafeSrcset(raw: string): boolean {
  for (const part of raw.split(',')) {
    const candidate = part.trim().split(/\s+/)[0];
    if (candidate && isUnsafeUrl(candidate)) return true;
  }
  return false;
}

/** Reject inline `style` attributes containing unsafe `url(...)` schemes. */
export function hasUnsafeStyleUrl(raw: string): boolean {
  const re = /url\(\s*(?:'([^']*)'|"([^"]*)"|([^)]*))\s*\)/gi;
  for (const match of raw.matchAll(re)) {
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (target && isUnsafeUrl(target)) return true;
  }
  return false;
}

/** Strip a trailing incomplete HTML tag or comment while markup is still streaming. */
export function stripIncompleteTail(raw: string): string {
  let html = raw;
  const commentStart = html.lastIndexOf('<!--');
  if (commentStart >= 0 && html.indexOf('-->', commentStart + 4) === -1) {
    html = html.slice(0, commentStart);
  }
  const lastOpen = html.lastIndexOf('<');
  if (lastOpen >= 0 && html.indexOf('>', lastOpen) === -1) {
    html = html.slice(0, lastOpen);
  }
  return html;
}

/** Remove disallowed tags, inline `on*` handlers, and `javascript:` URLs in place. */
export function sanitizeFragment(fragment: DocumentFragment | Element): void {
  const stack: Element[] = [...fragment.children];
  while (stack.length) {
    const el = stack.pop();
    if (!el) continue;
    const tag = el.tagName.toLowerCase();
    if (DISALLOWED_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const targetName = name.startsWith(':') ? name.slice(1) : name;
      const val = attr.value.trim();
      if (targetName.startsWith('on')) {
        el.removeAttribute(attr.name);
      } else if ((URL_ATTRS.has(name) || (tag === 'form' && name === 'action')) && isUnsafeUrl(val)) {
        el.removeAttribute(attr.name);
      } else if (name === 'srcset' && isUnsafeSrcset(val)) {
        el.removeAttribute(attr.name);
      } else if (name === 'style' && hasUnsafeStyleUrl(val)) {
        el.removeAttribute(attr.name);
      }
    }
    for (const child of el.children) stack.push(child);
  }
}

function nodeKey(node: Node): string | undefined {
  if (node.nodeType !== 1) return undefined;
  const el = node as Element;
  const explicit = el.getAttribute('key') || el.getAttribute('id') || el.getAttribute('name');
  return explicit ? `${el.tagName}:${explicit}` : undefined;
}

function syncAttributes(target: Element, source: Element, preserveLiveValue: boolean): void {
  const nextNames = new Set<string>();
  for (const attr of source.attributes) {
    nextNames.add(attr.name);
    if (preserveLiveValue && (attr.name === 'value' || attr.name === 'checked')) continue;
    if (target.getAttribute(attr.name) !== attr.value) {
      target.setAttribute(attr.name, attr.value);
    }
  }
  for (const attr of [...target.attributes]) {
    if (nextNames.has(attr.name)) continue;
    if (target.hasAttribute(`:${attr.name}`)) continue;
    if (preserveLiveValue && (attr.name === 'value' || attr.name === 'checked')) continue;
    target.removeAttribute(attr.name);
  }
}

/**
 * Incrementally patch `parent` to match `nextRoot`'s children while reusing matching elements
 * in place so controls, animations, and user edits survive streaming updates.
 */
export function patchChildren(
  parent: Element,
  nextRoot: DocumentFragment | Element,
  touchedNames?: ReadonlySet<string>,
  textTemplates?: WeakMap<Text, string>,
): void {
  const nextNodes = [...nextRoot.childNodes];
  const keyedExisting = new Map<string, Element>();
  for (const child of parent.childNodes) {
    const key = nodeKey(child);
    if (key) keyedExisting.set(key, child as Element);
  }

  let cursor: ChildNode | null = parent.firstChild;

  for (const nextNode of nextNodes) {
    const key = nodeKey(nextNode);
    let existing: ChildNode | null = null;

    const matchedKeyed = key ? keyedExisting.get(key) : undefined;
    if (key && matchedKeyed) {
      existing = matchedKeyed;
      keyedExisting.delete(key);
    } else if (cursor && cursor.nodeType === nextNode.nodeType) {
      if (cursor.nodeType === 1) {
        const curEl = cursor as Element;
        const nextEl = nextNode as Element;
        const curKey = nodeKey(curEl);
        if (!curKey && !key && curEl.tagName === nextEl.tagName) {
          existing = cursor;
        }
      } else {
        existing = cursor;
      }
    }

    if (existing) {
      if (existing !== cursor) {
        parent.insertBefore(existing, cursor);
      } else {
        cursor = cursor.nextSibling;
      }
      if (existing.nodeType === 1 && nextNode.nodeType === 1) {
        const el = existing as Element;
        const nextEl = nextNode as Element;
        const bindName = el.getAttribute('name');
        const preserveLive = Boolean(bindName && touchedNames?.has(bindName));
        syncAttributes(el, nextEl, preserveLive);
        patchChildren(el, nextEl, touchedNames, textTemplates);
      } else if (existing.nodeType === 3) {
        const prevTemplate = textTemplates?.get(existing as Text);
        // If this text node's original template hasn't changed, keep its interpolated display value without flickering.
        if (prevTemplate !== nextNode.textContent && existing.textContent !== nextNode.textContent) {
          existing.textContent = nextNode.textContent;
        }
      } else if (existing.textContent !== nextNode.textContent) {
        existing.textContent = nextNode.textContent;
      }
    } else {
      parent.insertBefore(nextNode.cloneNode(true), cursor);
    }
  }

  while (cursor) {
    const toRemove = cursor;
    cursor = cursor.nextSibling;
    toRemove.remove();
  }
}
