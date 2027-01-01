import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const require = createRequire(import.meta.url);

// Gem's published JS imports relative modules without extensions, which only bundlers resolve.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    specifier.startsWith('.') && !path.extname(specifier) && context.parentURL?.includes('/node_modules/')
      ? nextResolve(`${specifier}.js`, context)
      : nextResolve(specifier, context),
});

import * as chacha from '@noble/ciphers/chacha.js';
import * as hkdf from '@noble/hashes/hkdf.js';
import * as sha2 from '@noble/hashes/sha2.js';
import { memoryIndexedDB } from './indexed-db.mjs';
import { transpileTs } from './transpile.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const relayId = '01234567-89ab-cdef-0123-456789abcdef';
export const settingsKey = 'agentdeck.settings.v1';
export const deviceKey = 'agentdeck.device_id.v1';
export const resetKey = 'agentdeck.reset_pending.v1';
const compiledModules = new Map();
export const tick = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve();
  // Let mock network acks scheduled with setImmediate settle between microtask turns.
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 200; i++) await Promise.resolve();
};

const memoryStorage = () => {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
};

// Each fixture is a new document/module realm. Only browser storage and the
// simulated host survive reload; use the installed Relay SDK and App source.
export function documentFixture(previous, options = {}) {
  const localStorage = previous?.localStorage ?? memoryStorage();
  const sessionStorage = previous?.sessionStorage ?? memoryStorage();
  const indexedDB = previous?.indexedDB ?? memoryIndexedDB();
  const host = previous?.host ?? { sequence: 0 };
  if (!previous) {
    localStorage.setItem(settingsKey, JSON.stringify({ relayId: options.pairingId ?? relayId, agent: 'codex' }));
    localStorage.setItem('unrelated.preference', 'keep');
  }
  const sockets = [];
  const requests = [];
  const heldMethods = new Set();
  const heldStoredMethods = new Set();
  const timers = new Map();
  const haptics = [];
  const sttCalls = [];
  const ttsCalls = [];
  let timerId = 0;
  let now = 0;
  let reloads = 0;
  let hostEncryption;
  let outgoingEncryption;

  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor(url) {
      super();
      this.url = String(url);
      sockets.push(this);
    }
    send(data) {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      if (frame.type === 'message') {
        const request = outgoingEncryption
          ? { ...frame, payload: outgoingEncryption.readOutgoing(frame.payload) }
          : frame;
        requests.push(request);
        // The Relay acknowledges storage on receipt, independent of the host reply.
        const method = request.payload?.method;
        if (!frame.ephemeral && !heldStoredMethods.has(method)) {
          setImmediate(() => {
            if (this.readyState === 1) this.frame({ type: 'stored', message_id: frame.message_id });
          });
        }
      }
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
    frame(frame) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
    }
    binary(bytes) {
      this.dispatchEvent(new MessageEvent('message', { data: bytes.slice().buffer }));
    }
    /** `peers` simulates a Relay with presence; without it the Relay predates presence. */
    open(peers) {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
      this.frame({ type: 'ready', endpoint: '2', ...(peers && { peers }) });
    }
  }

  const window = new EventTarget();
  window.location = { reload: () => reloads++ };
  const document = new EventTarget();
  document.visibilityState = 'visible';
  const context = vm.createContext({
    // Build-time define and asset from `rsbuild.config.ts`.
    __SKILLS_HASH__: 'test',
    __SKILL_GROUPS__: {},
    fetch: async (url) => {
      assert.equal(url, '/skills.json');
      return { ok: true, json: async () => ({ hash: 'test', files: {} }) };
    },
    console,
    crypto,
    Map,
    Set,
    URL,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    GemElement: class {
      isConnected = true;
    },
    customElement: () => () => {},
    Uint8Array,
    btoa,
    atob,
    queueMicrotask,
    localStorage,
    sessionStorage,
    indexedDB,
    WebSocket: Socket,
    window,
    document,
    navigator: options.navigator ?? { language: 'en-US' },
    process: { env: { NODE_ENV: 'development' } },
    setTimeout: (fn, delay) => {
      timers.set(++timerId, { fn, delay, at: now + delay });
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    createStore: (initial) => {
      const listeners = new Set();
      const state = (patch) => {
        Object.assign(state, patch);
        for (const fn of [...listeners]) fn();
      };
      state.__listeners = listeners;
      return Object.assign(state, initial);
    },
    connect: (store, fn) => {
      store.__listeners?.add(fn);
      return () => store.__listeners?.delete(fn);
    },
  });
  class MockI18n {
    #detectLanguage() {
      const lang = context.navigator?.language || '';
      return (
        Object.keys(this.resources).find((code) => code === lang || lang.startsWith(`${code}-`)) ||
        this.fallbackLanguage
      );
    }
    constructor(options) {
      this.fallbackLanguage = options.fallbackLanguage || 'en';
      this.resources = options.resources || {};
      this.currentLanguage = options.currentLanguage || this.#detectLanguage();
      this.onChange = options.onChange;
    }
    setLanguage(lang) {
      this.currentLanguage = lang;
      this.onChange?.(lang);
    }
    resetLanguage() {
      this.setLanguage(this.#detectLanguage());
    }
    get(key, ...rest) {
      const pack = this.resources[this.currentLanguage] || this.resources[this.fallbackLanguage] || {};
      const raw = pack[key] ?? key;
      if (!rest.length) return raw;
      return raw.replace(/\$(\d+)/g, (_, i) => rest[Number(i) - 1] ?? '');
    }
  }

  const cache = new Map();
  function load(file) {
    if (file.endsWith('.json')) {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      data.default = data;
      return data;
    }
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    if (!compiledModules.has(file)) {
      compiledModules.set(file, transpileTs(readFileSync(file, 'utf8')));
    }
    const run = vm.runInContext(`(function(require,module,exports){${compiledModules.get(file)}\n})`, context, {
      filename: file,
    });
    run(
      (name) => {
        if (name === '@noble/ciphers/chacha.js') return chacha;
        if (name === '@noble/hashes/hkdf.js') return hkdf;
        if (name === '@noble/hashes/sha2.js') return sha2;
        if (name === '@tauri-apps/plugin-haptics') {
          return {
            notificationFeedback: async (type) => {
              haptics.push({ type: 'notification', value: type });
              return { status: 'ok', data: null };
            },
            selectionFeedback: async () => {
              haptics.push({ type: 'selection' });
              return { status: 'ok', data: null };
            },
            impactFeedback: async (style) => {
              haptics.push({ type: 'impact', value: style });
              return { status: 'ok', data: null };
            },
            vibrate: async (duration) => {
              haptics.push({ type: 'vibrate', value: duration });
              return { status: 'ok', data: null };
            },
          };
        }
        if (name === 'tauri-plugin-stt-api') {
          return {
            checkPermission: async () => ({ microphone: 'granted', speechRecognition: 'granted' }),
            requestPermission: async () => ({ microphone: 'granted', speechRecognition: 'granted' }),
            onResult: async () => () => {},
            onError: async () => () => {},
            startListening: async (opts) => sttCalls.push(opts),
            stopListening: async () => {},
          };
        }
        if (name === 'tauri-plugin-tts-api') {
          return {
            speak: async (opts) => ttsCalls.push(opts),
            stop: async () => {},
          };
        }
        if (name === '@tauri-apps/api/core') return { isTauri: () => false };
        if (name === '@tauri-apps/plugin-opener') return { openUrl: async () => {} };
        if (name === '@mantou/tap-ui/lib/encode') {
          return load(path.join(root, 'node_modules/@mantou/tap-ui/lib/encode.js'));
        }
        // Encoding uses the real Tap UI module; its number helpers are unrelated.
        if (file.endsWith('/@mantou/tap-ui/lib/encode.js') && name === './number') return {};
        if (name === 'relay-client-ts') {
          return load(path.join(root, 'node_modules/relay-client-ts/src/relay-client.ts'));
        }
        if (name === '@mantou/gem') {
          return { connect: context.connect };
        }
        // These unit tests exercise application tool handlers; Gem tests cover registration and SWC schemas.
        if (name === '@mantou/gem/lib/webmcp') {
          return { agentTool: () => () => {} };
        }
        if (name === '@mantou/gem/helper/i18n') {
          return { I18n: MockI18n };
        }
        if (name === '@mantou/tap-ui/lib/utils') {
          return { getStringFromTemplate: (t) => (typeof t === 'string' ? t : t?.strings ? t.strings.join('') : '') };
        }
        if (name === '@mantou/tap-ui/lib/locale') {
          return { loadLocale: () => Promise.resolve() };
        }
        if (name.startsWith('@mantou/tap-ui/locales/')) {
          return {};
        }
        if (name === '@mantou/tap-ui/elements/toast') {
          return { Toast: { open: () => {} } };
        }
        if (name === '@mantou/tap-ui/elements/action-sheet') {
          return { ActionSheet: { open: async () => undefined } };
        }
        if (name === '@mantou/tap-ui/elements/sheet') {
          return { Sheet: { open: () => Object.assign(Promise.resolve(), { sheet: { close: () => {} } }) } };
        }
        if (name === '@mantou/tap-ui/elements/stack') {
          return { Stack: { instance: undefined } };
        }
        if (name === '@mantou/tap-ui/elements/swipeout') {
          return { TapSwipeoutElement: { activeSwipeout: undefined } };
        }
        if (name === 'src/navigation') {
          return { openScreen: () => {}, ...options.navigation };
        }
        if (name === '@mantou/tap-ui/lib/cache') {
          const { Cache } = require('@mantou/tap-ui/lib/cache');
          return { Cache };
        }
        if (name === '@mantou/tap-ui/lib/timer') {
          return { throttle: (fn) => fn, debounce: (fn) => fn };
        }
        if (name.startsWith('src/')) {
          return load(path.join(root, name.endsWith('.json') ? name : `${name}.ts`));
        }
        if (name.endsWith('.json')) {
          return load(path.resolve(path.dirname(file), name));
        }
        return load(path.resolve(path.dirname(file), `${name}.ts`));
      },
      module,
      module.exports,
    );
    return module.exports;
  }
  const app = Object.assign(
    {},
    ...[
      'config',
      'i18n',
      'state/store',
      'state/sessions',
      'state/config-options',
      'session/config-options',
      'state/app',
      'state/cache',
      'session/events',
      'session/timeline',
      'attachment/message',
      'session/voice-chat',
      'session/elicitation',
      'state/user-input',
      'state/tasks',
      'agent/transport',
      'lib/speech-recognition',
      'lib/speech-synthesis',
      'elements/webmcp-tools',
    ].map((name) => load(path.join(root, `src/${name}.ts`))),
    { isSessionOpened: (sessionId) => app.getRuntime(sessionId).load === 'loaded' },
  );
  const remoteSession = { sessionId: 's1', cwd: '/tmp', agent: 'codex', title: 'Reset test' };
  const encryption = load(path.join(root, 'src/agent/encryption.ts'));
  const pairingId = app.agentdeckStore.settings.relayId;
  if (pairingId.startsWith('adk1_')) {
    hostEncryption = new encryption.RelayEncryption(pairingId, 'host', 'host');
    outgoingEncryption = new encryption.RelayEncryption(pairingId, 'app', 'unused');
  }
  const processed = new Set();
  const sessionSeqs = new Map();
  const sessionEpochs = new Map();
  host.unreadSessions ??= new Set();
  const { unreadSessions } = host;
  const nextSeq = (sessionId) => {
    const seq = (sessionSeqs.get(sessionId) ?? 0) + 1;
    sessionSeqs.set(sessionId, seq);
    return seq;
  };
  const deliver = (payload) => {
    const sequence = ++host.sequence;
    sockets.at(-1).frame({
      type: 'message',
      message_id: `host-${sequence}`,
      sequence,
      payload: hostEncryption ? hostEncryption.seal(payload) : payload,
    });
  };
  const reply = (request, result) => deliver({ id: request.payload.id, result, peerId: 1 });
  const emitEvent = (sessionId, event, { agent = 'codex', epoch } = {}) => {
    const resolvedEpoch = epoch ?? sessionEpochs.get(sessionId) ?? 'ep-1';
    sessionEpochs.set(sessionId, resolvedEpoch);
    const seq = event.seq ?? nextSeq(sessionId);
    if (seq > (sessionSeqs.get(sessionId) ?? 0)) sessionSeqs.set(sessionId, seq);
    if (event.event === 'turn_ended' && !event.error && event.stopReason !== 'cancelled') {
      unreadSessions.add(sessionId);
    }
    deliver({
      method: 'agent_session_event',
      peerId: 1,
      params: { agent, sessionId, epoch: resolvedEpoch, event: { ...event, seq } },
    });
    return seq;
  };
  const emitTurnAnswer = (sessionId, text, { agent = 'codex', epoch, stopReason = 'end_turn', error, code } = {}) => {
    if (text) {
      emitEvent(
        sessionId,
        {
          event: 'session_update',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        },
        { agent, epoch },
      );
    }
    emitEvent(
      sessionId,
      {
        event: 'turn_ended',
        ...(error ? { error, ...(code ? { code } : {}) } : { stopReason }),
      },
      { agent, epoch },
    );
  };
  const emitSessionState = (state) => {
    deliver({ method: 'agent_session_state', peerId: 1, params: state });
  };
  let nextEpochCounter = 0;
  async function settleHost() {
    for (let pass = 0; pass < 12; pass++) {
      await tick();
      for (const request of [...requests]) {
        const { method, params } = request.payload;
        if (!method || processed.has(request.message_id) || heldMethods.has(method)) continue;
        const sessionId = params?.sessionId ?? 's1';
        const agent = params?.agent ?? 'codex';
        let openResult;
        if (method === 'agent_session_open') {
          const existingEpoch = sessionEpochs.get(sessionId);
          const freshLoad = !existingEpoch;
          const epoch = existingEpoch ?? `ep-${++nextEpochCounter}`;
          const seq = sessionSeqs.get(sessionId) ?? 0;
          const incremental = !freshLoad && params?.sinceEpoch === epoch && (params?.sinceSeq ?? 0) <= seq;
          sessionEpochs.set(sessionId, epoch);
          openResult = {
            sessionId,
            agent,
            epoch,
            seq,
            running: false,
            userInputs: [],
            fullReplay: !incremental,
            freshLoad,
          };
        }
        const results = {
          peer_attach: { peerId: 1, version: options.hostVersion ?? app.MIN_DAEMON_VERSION, customAgents: [] },
          agent_session_list: {
            sessions: [{ ...remoteSession, ...(unreadSessions.has(remoteSession.sessionId) ? { unread: true } : {}) }],
          },
          agent_active_sessions: { sessions: [], userInputs: [] },
          agent_session_close: { closed: true },
          agent_session_unsubscribe: { ok: true },
          agent_session_set_unread: { ok: true },
          ...(openResult ? { agent_session_open: openResult } : {}),
          agent_session_options: null,
          agent_session_create: { sessionId: 'created', agent, epoch: 'ep-created', seq: 0 },
          task_list: { tasks: [] },
        };
        if (!(method in results)) continue;
        if (method === 'agent_session_close') {
          sessionEpochs.delete(sessionId);
          sessionSeqs.delete(sessionId);
        } else if (method === 'agent_session_create') {
          sessionEpochs.set('created', 'ep-created');
          sessionSeqs.set('created', 0);
        } else if (method === 'agent_session_set_unread') {
          if (params?.unread) unreadSessions.add(sessionId);
          else unreadSessions.delete(sessionId);
        }
        processed.add(request.message_id);
        sockets.at(-1).frame({ type: 'stored', message_id: request.message_id });
        reply(request, results[method]);
      }
    }
    await tick();
  }
  async function connect() {
    await app.startApp();
    sockets.at(-1).open();
    await settleHost();
  }
  async function openSession(sessionId = 's1') {
    const loading = app.ensureSessionLoaded(sessionId);
    await settleHost();
    await loading;
    assert.equal(app.isSessionOpened(sessionId), true);
  }

  return {
    app,
    encryption,
    transport: load(path.join(root, 'src/agent/transport.ts')),
    rpc: load(path.join(root, 'src/agent/rpc.ts')),
    window,
    document,
    timers,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, timer] = next;
        now = timer.at;
        timers.delete(id);
        timer.fn();
        await tick();
      }
      now = end;
      await tick();
    },
    localStorage,
    sessionStorage,
    indexedDB,
    /** Relay store contents: the route, receive cursor and outbox in send order. */
    relayState: () => {
      const { cursor, ...queued } = Object.fromEntries(indexedDB.records('agentdeck-relay'));
      const outbox = Object.values(queued)
        .sort((a, b) => a.order - b.order)
        .map((record) => record.message);
      return { ...cursor, outbox };
    },
    host,
    sockets,
    requests,
    heldMethods,
    heldStoredMethods,
    haptics,
    sttCalls,
    ttsCalls,
    deliver,
    reply,
    emitEvent,
    emitTurnAnswer,
    emitSessionState,
    connect,
    openSession,
    settleHost,
    get reloads() {
      return reloads;
    },
  };
}
