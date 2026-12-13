import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentFixture, relayId, tick } from './helpers/app-fixture.mjs';

const cachedCount = (fixture) => fixture.indexedDB.records('agentdeck-session-cache').size;

test('reopening a cached session after restart shows messages at once and catches up incrementally', async () => {
  const first = documentFixture();
  await first.connect();
  const untrack = first.app.trackSessionPage('s1');
  await first.openSession('s1');

  assert.equal(first.app.sendPrompt('s1', 'Hello'), true);
  await tick();
  first.reply(
    first.requests.find((r) => r.payload.method === 'agent_prompt'),
    { ok: true, agent: 'codex', sessionId: 's1' },
  );
  first.emitTurnAnswer('s1', 'Hi there');
  await tick();
  assert.equal(first.app.getMessages('s1').length, 2);
  assert.equal(cachedCount(first), 1);
  untrack();
  await tick();

  // Cold restart: offline open hydrates cached history immediately before connecting.
  const second = documentFixture(first);
  second.heldMethods.add('agent_session_open');
  await second.app.startApp();
  await second.app.ensureSessionLoaded('s1');

  assert.equal(second.app.getRuntime('s1').cached, true);
  assert.equal(second.app.getRuntime('s1').load, 'idle');
  assert.deepEqual([...second.app.getMessages('s1').map((m) => m.text)], ['Hello', 'Hi there']);

  // Connecting syncs incrementally with the cached (epoch, seq) while keeping cached messages visible.
  second.sockets.at(-1).open();
  await second.settleHost();
  const opening = second.app.ensureSessionLoaded('s1');
  await tick();

  assert.equal(second.app.getRuntime('s1').cached, true);
  assert.equal(second.app.getRuntime('s1').load, 'loading');
  assert.equal(second.app.getMessages('s1').length, 2, 'cached messages stay visible during sync');

  const openReq = second.requests.findLast((r) => r.payload.method === 'agent_session_open');
  assert.equal(openReq.payload.params.sinceEpoch, 'ep-1');
  assert.equal(openReq.payload.params.sinceSeq, 2);

  second.deliver({
    id: openReq.payload.id,
    peerId: 1,
    event: {
      events: [
        { seq: 3, event: 'turn_started' },
        {
          seq: 4,
          event: 'session_update',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Follow-up' } },
        },
        { seq: 5, event: 'turn_ended', stopReason: 'end_turn' },
      ],
    },
  });
  second.reply(openReq, {
    sessionId: 's1',
    agent: 'codex',
    epoch: 'ep-1',
    seq: 5,
    running: false,
    userInputs: [],
    fullReplay: false,
    freshLoad: false,
  });
  await opening;

  assert.equal(second.app.getRuntime('s1').cached, false);
  assert.equal(second.app.getRuntime('s1').load, 'loaded');
  assert.deepEqual([...second.app.getMessages('s1').map((m) => m.text)], ['Hello', 'Hi there', 'Follow-up']);
});

test('fullReplay replaces cached messages and subagents after daemon restart', async () => {
  const first = documentFixture();
  await first.connect();
  await first.openSession('s1');
  first.emitEvent('s1', { event: 'turn_started' });
  first.emitEvent('s1', {
    event: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Stale reply' } },
  });
  first.emitEvent('s1', {
    event: 'session_update',
    update: { sessionUpdate: 'subagent_update', sessionId: 'child-1', title: 'Helper' },
  });
  first.emitEvent('s1', {
    event: 'session_update',
    childSessionId: 'child-1',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Child output' } },
  });
  first.emitEvent('s1', { event: 'turn_ended', stopReason: 'end_turn' });
  await tick();

  const second = documentFixture(first);
  second.heldMethods.add('agent_session_open');
  await second.connect();
  const opening = second.app.ensureSessionLoaded('s1');
  await tick();

  assert.equal(second.app.getRuntime('s1').cached, true);
  assert.equal(second.app.getMessages('s1')[0].text, 'Stale reply');
  assert.equal(second.app.getMessages('child-1')[0].text, 'Child output');

  const openReq = second.requests.findLast((r) => r.payload.method === 'agent_session_open');
  second.deliver({
    id: openReq.payload.id,
    peerId: 1,
    event: {
      events: [
        { seq: 1, event: 'turn_started' },
        {
          seq: 2,
          event: 'session_update',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fresh reply' } },
        },
        { seq: 3, event: 'turn_ended', stopReason: 'end_turn' },
      ],
    },
  });
  second.reply(openReq, {
    sessionId: 's1',
    agent: 'codex',
    epoch: 'ep-new',
    seq: 3,
    running: false,
    userInputs: [],
    fullReplay: true,
    freshLoad: true,
  });
  await opening;

  assert.deepEqual([...second.app.getMessages('s1').map((m) => m.text)], ['Fresh reply']);
  assert.equal(second.app.getMessages('child-1').length, 0);
  assert.equal(second.app.getRuntime('s1').subagents, undefined);
});

test('leaving mid-turn caches preview text without epoch so restart performs a clean full replay', async () => {
  const first = documentFixture();
  await first.connect();
  const untrack = first.app.trackSessionPage('s1');
  await first.openSession('s1');
  first.emitEvent('s1', { event: 'turn_started' });
  first.emitEvent('s1', {
    event: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial' } },
  });
  await tick();
  untrack();
  await tick();

  const second = documentFixture(first);
  second.heldMethods.add('agent_session_open');
  await second.connect();
  const opening = second.app.ensureSessionLoaded('s1');
  await tick();

  assert.equal(second.app.getMessages('s1')[0].text, 'Partial');
  assert.equal(second.app.getMessages('s1')[0].streaming, false);
  const openReq = second.requests.findLast((r) => r.payload.method === 'agent_session_open');
  assert.equal(openReq.payload.params.sinceEpoch, undefined);
  assert.equal(openReq.payload.params.sinceSeq, undefined);

  second.reply(openReq, {
    sessionId: 's1',
    agent: 'codex',
    epoch: 'ep-1',
    seq: 2,
    running: false,
    userInputs: [],
    fullReplay: true,
    freshLoad: false,
  });
  await opening;
});

test('session cache evicts oldest entries past LRU cap and clears on delete, close, pairing removal, and reset', async () => {
  const fixture = documentFixture();
  const cache = fixture.app;

  for (let i = 1; i <= 32; i++) {
    await cache.writeCachedSession(relayId, 'codex', `s-${i}`, {
      messages: [{ id: `m-${i}`, role: 'agent', text: `msg ${i}` }],
      epoch: 'ep-1',
      lastSeq: i,
    });
  }
  assert.equal(cachedCount(fixture), 30);
  assert.equal(await cache.readCachedSession(relayId, 'codex', 's-1'), undefined);
  assert.equal(await cache.readCachedSession(relayId, 'codex', 's-2'), undefined);
  assert.equal((await cache.readCachedSession(relayId, 'codex', 's-32'))?.messages[0].text, 'msg 32');

  // Removing one pairing removes only that host's cached sessions.
  const otherHost = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  await cache.writeCachedSession(otherHost, 'codex', 'other-1', {
    messages: [{ id: 'mo', role: 'agent', text: 'other host' }],
  });
  cache.removePairing(relayId);
  await tick();
  assert.equal(await cache.readCachedSession(relayId, 'codex', 's-32'), undefined);
  assert.equal((await cache.readCachedSession(otherHost, 'codex', 'other-1'))?.messages[0].text, 'other host');

  // Connect, cache s1, then closeSession clears its cache entry.
  await fixture.connect();
  await fixture.openSession('s1');
  await tick();
  assert.ok(await cache.readCachedSession(relayId, 'codex', 's1'));
  const closing = fixture.app.closeSession('s1');
  await fixture.settleHost();
  await closing;
  assert.equal(await cache.readCachedSession(relayId, 'codex', 's1'), undefined);

  // Re-open s1, then deleteSession clears its cache entry.
  await fixture.openSession('s1');
  await tick();
  assert.ok(await cache.readCachedSession(relayId, 'codex', 's1'));
  await fixture.app.deleteSession('s1');
  await tick();
  assert.equal(await cache.readCachedSession(relayId, 'codex', 's1'), undefined);

  // hardResetApp clears remaining cached sessions on reload.
  assert.ok(await cache.readCachedSession(otherHost, 'codex', 'other-1'));
  fixture.app.hardResetApp();
  const fresh = documentFixture(fixture);
  await fresh.connect();
  assert.equal(cachedCount(fresh), 0);
});
