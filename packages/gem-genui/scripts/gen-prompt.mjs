/**
 * Generates `src/prompt/elements.generated.ts` directly from:
 * 1. Local Gem element sources analyzed by `gem-analyzer`
 * 2. Imported `@mantou/tap-ui` primitives parsed from their compiled decorators & `.d.ts`
 *
 * Run via `pnpm -C packages/gem-genui gen:prompt`.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getJSDocCommentsAndTags,
  getJSDocTags,
  getTextOfJSDocComment,
  isClassDeclaration,
  isJSDoc,
  isPropertyDeclaration,
} from 'typescript/ast';
import { API } from 'typescript/sync';

// `@mantou/gem` uses extensionless relative ESM imports internally; resolve `.js` for Node.
registerHooks({
  resolve(specifier, ctx, next) {
    try {
      return next(specifier, ctx);
    } catch (error) {
      if (specifier.startsWith('.')) {
        try {
          return next(`${specifier}.js`, ctx);
        } catch {
          // fall through
        }
      }
      throw error;
    }
  },
});

const { Analyzer } = await import('gem-analyzer');

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tapUiDir = path.resolve(pkgRoot, 'node_modules/@mantou/tap-ui/elements');

const LOCAL_FILES = ['src/tap/layout.ts', 'src/tap/controls.ts', 'src/core/var.ts'];

// Tap UI elements that have HTML-friendly `<gen-*>` wrappers in `src/tap/controls.ts`.
const WRAPPED_TAP_TAGS = new Set([
  'tap-segmented',
  'tap-select',
  'tap-radio-group',
  'tap-checkbox-group',
  'tap-collapse',
  'tap-input-group',
]);

function cleanType(raw) {
  if (!raw) return 'string';
  return raw
    .replace(/\s*\|\s*""/g, '')
    .replace(/\s*\|\s*''/g, '')
    .replace(/^StringList<(.+)>$/, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function toKebab(name) {
  return name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function normalizeElementDetail(el) {
  const attributes = el.properties
    .filter((p) => p.attribute && !p.deprecated)
    .map((p) => ({
      name: p.attribute,
      type: cleanType(p.type),
      ...(p.description ? { description: p.description } : {}),
    }));
  const events = el.properties.filter((p) => p.event && !p.deprecated).map((p) => p.event);
  return {
    name: el.name,
    ...(el.description ? { description: el.description } : {}),
    attributes,
    ...(events.length ? { events } : {}),
  };
}

/**
 * Extract metadata for imported `@mantou/tap-ui/elements/<mod>` files by combining
 * decorator lists in `<mod>.js` with type & JSDoc declarations in `<mod>.d.ts`.
 */
function analyzeTapUiModule(tsApi, modName) {
  const jsPath = path.join(tapUiDir, `${modName}.js`);
  const dtsPath = path.join(tapUiDir, `${modName}.d.ts`);
  const jsText = readFileSync(jsPath, 'utf8');
  const dtsText = readFileSync(dtsPath, 'utf8');

  const lease = tsApi.createSourceFile(dtsPath, dtsText);
  const sf = lease.sourceFile;
  const classMembers = new Map();
  const classDocs = new Map();
  try {
    for (const stmt of sf.statements) {
      if (!isClassDeclaration(stmt) || !stmt.name) continue;
      const className = stmt.name.text;
      const readDoc = (node) =>
        getJSDocCommentsAndTags(node)
          .filter(isJSDoc)
          .map((d) => getTextOfJSDocComment(d.comment) ?? '')
          .filter(Boolean)
          .join(' ')
          .trim();
      const doc = readDoc(stmt);
      if (doc) classDocs.set(className, doc);
      const members = new Map();
      for (const member of stmt.members) {
        if (!isPropertyDeclaration(member) || !member.name) continue;
        const propName = member.name.getText(sf);
        const typeText = member.type ? cleanType(member.type.getText(sf)) : 'string';
        const memberDoc = readDoc(member);
        const deprecated = getJSDocTags(member).some((t) => t.tagName.text === 'deprecated');
        members.set(propName, { type: typeText, description: memberDoc, deprecated });
      }
      classMembers.set(className, members);
    }
  } finally {
    lease.dispose();
  }

  const results = [];
  const classRe = /let\s+(\w+)\s*=\s*\(\(\)\s*=>\s*\{([\s\S]*?)return\s+\1\s*=\s*_classThis;/g;
  for (const match of jsText.matchAll(classRe)) {
    const [, className, body] = match;
    const tagMatch = /customElement\(['"]([^'"]+)['"]\)/.exec(body);
    if (!tagMatch) continue;
    const tag = tagMatch[1];
    if (WRAPPED_TAP_TAGS.has(tag)) continue;

    const members = classMembers.get(className) ?? new Map();
    const attributes = [];
    const events = [];

    const decRe = /_([A-Za-z0-9_]+)_decorators\s*=\s*\[([^\]]+)\]/g;
    for (const dm of body.matchAll(decRe)) {
      const [, propName, decList] = dm;
      const info = members.get(propName);
      if (info?.deprecated) continue;
      if (/\b(?:attribute|boolattribute|numattribute)\b/.test(decList)) {
        const attrName = toKebab(propName);
        attributes.push({
          name: attrName,
          type:
            info?.type ||
            (decList.includes('boolattribute') ? 'boolean' : decList.includes('numattribute') ? 'number' : 'string'),
          ...(info?.description ? { description: info.description } : {}),
        });
      } else if (/\b(?:emitter|globalemitter)\b/.test(decList)) {
        events.push(toKebab(propName));
      }
    }

    const description = classDocs.get(className);
    results.push({
      name: tag,
      ...(description ? { description } : {}),
      attributes,
      ...(events.length ? { events } : {}),
    });
  }
  return results;
}

const analyzer = new Analyzer({ cwd: pkgRoot });
const elements = [];
try {
  for (const rel of LOCAL_FILES) {
    const { elements: found } = analyzer.analyze(rel);
    for (const el of found) {
      elements.push(normalizeElementDetail(el));
    }
  }
} finally {
  analyzer.close();
}

const controlsSrc = readFileSync(path.join(pkgRoot, 'src/tap/controls.ts'), 'utf8');
const tapImports = [...controlsSrc.matchAll(/import\s+['"]@mantou\/tap-ui\/elements\/([^'"]+)['"]/g)].map((m) => m[1]);
const tsApi = new API();
try {
  for (const modName of tapImports) {
    elements.push(...analyzeTapUiModule(tsApi, modName));
  }
} finally {
  tsApi.close();
}

const outPath = path.join(pkgRoot, 'src/prompt/elements.generated.ts');
const output = `// Generated by scripts/gen-prompt.mjs using gem-analyzer. Do not edit manually.
import type { PromptElement } from './index.js';

export const GENERATED_ELEMENTS: readonly PromptElement[] = ${JSON.stringify(elements, null, 2)};
`;
writeFileSync(outPath, output, 'utf8');

console.log(`Generated ${elements.length} element contracts -> ${path.relative(pkgRoot, outPath)}`);
