import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { memoryIndexedDB } from './helpers/indexed-db.mjs';

const source = readFileSync(new URL('../src/state/widget-state.ts', import.meta.url), 'utf8');
const databaseSource = readFileSync(new URL('../src/lib/database.ts', import.meta.url), 'utf8');
const databaseOutput = ts.transpileModule(databaseSource, {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
}).outputText;
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
});

const config = {};
vm.runInNewContext(
  ts.transpileModule(readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
  }).outputText,
  { exports: config, require: () => ({}) },
);

const timerMock = {
  debounce: (fn, wait = 500) => {
    let timer = 0;
    return (...args) =>
      new Promise((resolve, reject) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          Promise.resolve(fn(...args))
            .then(resolve)
            .catch(reject);
        }, wait);
      });
  },
};

function load(indexedDB) {
  const exports = {};
  const database = {};
  vm.runInNewContext(databaseOutput, { exports: database, indexedDB, setTimeout, clearTimeout });
  vm.runInNewContext(outputText, {
    exports,
    console,
    require: (name) => {
      if (name === 'src/config') return config;
      if (name === '@mantou/tap-ui/lib/timer') return timerMock;
      return database;
    },
  });
  return exports;
}

test('widget state debounces writes, persists across reloads in IndexedDB, and cleans up on removal', async () => {
  const idb = memoryIndexedDB();
  const first = load(idb);

  first.saveWidgetState('s1', 'm1:0', { seats: 5, yearly: false });
  first.saveWidgetState('s1', 'm1:0', { seats: 10, yearly: true });
  first.saveWidgetState('s1', 'm1:1', { note: 'keep' });

  // Memory cache reflects latest edits synchronously before IndexedDB debounce fires.
  assert.deepEqual(JSON.parse(JSON.stringify(first.getCachedWidgetState('s1', 'm1:0'))), {
    seats: 10,
    yearly: true,
  });

  await first.flushWidgetStates();

  // Cold reload with fresh module instance backed by the same IndexedDB.
  const second = load(idb);
  assert.equal(second.getCachedWidgetState('s1', 'm1:0'), undefined);
  const loaded = await second.loadSessionWidgetStates('s1');
  assert.deepEqual(JSON.parse(JSON.stringify(loaded)), {
    'm1:0': { seats: 10, yearly: true },
    'm1:1': { note: 'keep' },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(second.getCachedWidgetState('s1', 'm1:1'))), {
    note: 'keep',
  });

  // Deleting a session removes its persisted widget state.
  await second.removeSessionWidgetStates('s1');
  assert.equal(second.getCachedWidgetState('s1', 'm1:0'), undefined);

  const third = load(idb);
  assert.deepEqual(JSON.parse(JSON.stringify(await third.loadSessionWidgetStates('s1'))), {});
});
