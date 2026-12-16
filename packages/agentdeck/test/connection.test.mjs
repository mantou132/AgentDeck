import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentFixture, tick } from './helpers/app-fixture.mjs';

const outbox = (fixture) => fixture.relayState().outbox;

test('foreground and online keep a live connection; manual reconnect resyncs open session', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  const untrack = fixture.app.trackSessionPage('s1');
  await fixture.openSession();
  fixture.app.sendPrompt('s1', 'long task');
  await tick();
  const prompt = fixture.requests.find((request) => request.payload.method === 'agent_prompt');
  fixture.sockets.at(-1).frame({ type: 'stored', message_id: prompt.message_id });
  fixture.reply(prompt, { ok: true, agent: 'codex', sessionId: 's1' });
  await tick();
  const socket = fixture.sockets.at(-1);
  fixture.window.dispatchEvent(new Event('online'));
  fixture.document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(fixture.sockets.length, 1);
  assert.equal(socket.readyState, socket.constructor.OPEN);
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');

  fixture.heldMethods.add('agent_session_open');
  fixture.heldMethods.add('agent_active_sessions');
  fixture.transport.reconnectTransport(true);
  await tick();
  assert.equal(new URL(fixture.sockets.at(-1).url).searchParams.has('ack_head'), false);
  assert.equal(fixture.app.isTurnRunning('s1'), true);
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  const activeReq = fixture.requests.findLast((r) => r.payload.method === 'agent_active_sessions');
  fixture.reply(activeReq, { sessions: [{ agent: 'codex', sessionId: 's1' }], userInputs: [] });
  const reopen = fixture.requests.findLast((r) => r.payload.method === 'agent_session_open');
  assert.equal(reopen.payload.params.sinceEpoch, 'ep-1');
  assert.equal(reopen.payload.params.sinceSeq, 0);
  fixture.reply(reopen, {
    sessionId: 's1',
    agent: 'codex',
    epoch: 'ep-1',
    seq: 0,
    running: true,
    userInputs: [],
    fullReplay: false,
    freshLoad: false,
  });
  await tick();
  fixture.emitTurnAnswer('s1', 'missed response');
  await tick();
  assert.equal(fixture.app.isTurnRunning('s1'), false);
  assert.equal(fixture.app.getMessages('s1').at(-1).text, 'missed response');
  assert.equal(fixture.requests.filter((request) => request.payload.method === 'agent_prompt').length, 1);
  untrack();
});

test('automatic SDK reconnect also keeps the receive cursor and unacknowledged request ID', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  const untrack = fixture.app.trackSessionPage('s1');
  await fixture.openSession();
  fixture.heldStoredMethods.add('agent_prompt');
  fixture.app.sendPrompt('s1', 'task');
  await tick();
  const prompt = fixture.requests.at(-1);
  const cursor = fixture.relayState().lastReceived;
  fixture.sockets.at(-1).close();
  await fixture.advance(1000);
  const socket = fixture.sockets.at(-1);
  assert.equal(new URL(socket.url).searchParams.has('ack_head'), false);
  assert.equal(fixture.relayState().lastReceived, cursor);
  socket.open();
  await fixture.settleHost();
  const replay = socket.sent.find((frame) => frame.payload?.method === 'agent_prompt');
  assert.equal(replay.message_id, prompt.message_id);
  fixture.reply(prompt, { ok: true, agent: 'codex', sessionId: 's1' });
  fixture.emitTurnAnswer('s1', 'done');
  await tick();
  assert.deepEqual(
    Array.from(fixture.app.getMessages('s1'), (message) => message.text),
    ['task', 'done'],
  );
  assert.equal(fixture.app.runningSessionIds().length, 0);
  untrack();
});

test('Relay ready does not enable App until host attach succeeds; timeout can be retried', async () => {
  const fixture = documentFixture();
  fixture.heldMethods.add('peer_attach');
  await fixture.connect();
  assert.equal(fixture.app.agentdeckStore.connection, 'attaching');
  assert.equal(
    fixture.requests.some((request) => request.payload.method === 'agent_session_list'),
    false,
  );
  await fixture.advance(10_000);
  assert.equal(fixture.app.agentdeckStore.connection, 'unavailable');
  assert.match(fixture.app.agentdeckStore.connectionError, /Connecting to host timed out/);
  assert.equal(outbox(fixture).length, 0, 'expired unacknowledged attach is withdrawn');
  fixture.heldMethods.clear();
  await fixture.app.refreshSessions();
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
  assert.equal(fixture.app.sessionsStore.sessions.length, 1);
});

test('host frames arriving ahead of the attach reply keep the attach alive', async () => {
  const fixture = documentFixture();
  fixture.heldMethods.add('peer_attach');
  await fixture.connect();
  await fixture.advance(8000);
  fixture.deliver({ id: 'earlier-prompt', event: {}, peerId: 1 });
  await tick();
  await fixture.advance(8000);
  assert.equal(fixture.app.agentdeckStore.connection, 'attaching');
  await fixture.advance(2000);
  assert.equal(fixture.app.agentdeckStore.connection, 'unavailable');
});

test('Relay handshake watchdog recovers a socket stuck before ready', async () => {
  const fixture = documentFixture();
  fixture.app.startApp();
  await fixture.advance(10_000);
  assert.match(fixture.app.agentdeckStore.connectionError, /Connecting to Relay timed out/);
  assert.equal(fixture.sockets[0].readyState, 3);
  await fixture.advance(3000);
  assert.equal(fixture.sockets.length, 2);
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
});

test('ack_head requested at start survives a first connection that never opens', async () => {
  const fixture = documentFixture();
  fixture.app.startApp();
  assert.equal(new URL(fixture.sockets[0].url).searchParams.get('ack_head'), 'true');
  await fixture.advance(13_000);
  assert.equal(new URL(fixture.sockets[1].url).searchParams.get('ack_head'), 'true');
  fixture.sockets[1].open();
  await fixture.settleHost();
  fixture.transport.reconnectTransport(true);
  await tick();
  assert.equal(new URL(fixture.sockets[2].url).searchParams.has('ack_head'), false);
});

const attaches = (fixture) => fixture.requests.filter((request) => request.payload.method === 'peer_attach').length;

test('with Relay presence an offline host shows at once and attaches when it comes online', async () => {
  const fixture = documentFixture();
  await fixture.app.startApp();
  const socket = fixture.sockets.at(-1);
  assert.equal(new URL(socket.url).searchParams.get('presence'), 'true');
  socket.open([]);
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'unavailable');
  assert.match(fixture.app.agentdeckStore.connectionError, /Host is offline/);
  assert.equal(attaches(fixture), 0, 'no attach waits for an offline host');
  socket.frame({ type: 'peer_connected', device_id: 'host' });
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
  assert.equal(attaches(fixture), 1);
});

test('with Relay presence a leaving host fails timed calls at once and keeps running turns intact', async () => {
  const fixture = documentFixture();
  await fixture.app.startApp();
  fixture.sockets.at(-1).open(['host']);
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
  await fixture.openSession();
  fixture.app.sendPrompt('s1', 'long task');
  await tick();
  fixture.reply(fixture.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  const browse = fixture.transport.agentApi.browseFiles('/tmp');
  await tick();
  fixture.sockets.at(-1).frame({ type: 'peer_disconnected', device_id: 'host' });
  await assert.rejects(browse, /Host is offline/);
  assert.equal(fixture.app.agentdeckStore.connection, 'unavailable');
  assert.equal(fixture.app.isTurnRunning('s1'), true);
});

test('with Relay presence a replacing host connection re-attaches and host_reconnected is ignored', async () => {
  const fixture = documentFixture();
  await fixture.app.startApp();
  fixture.sockets.at(-1).open(['host']);
  await fixture.settleHost();
  assert.equal(attaches(fixture), 1);
  fixture.deliver({ method: 'host_reconnected', params: {} });
  await fixture.settleHost();
  assert.equal(attaches(fixture), 1);
  // A host restarted before the Relay dropped its stale socket: an earlier attach may be lost.
  fixture.sockets.at(-1).frame({ type: 'peer_connected', device_id: 'host', replaced: true });
  await fixture.settleHost();
  assert.equal(attaches(fixture), 2);
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
});

test('without Relay presence host_reconnected re-attaches', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  assert.equal(attaches(fixture), 1);
  fixture.deliver({ method: 'host_reconnected', params: {} });
  await fixture.settleHost();
  assert.equal(attaches(fixture), 2);
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
});

test('a session opened while reconnecting stays idle without an error and loads once connected', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  fixture.sockets.at(-1).close();
  await fixture.app.ensureSessionLoaded('s1');
  assert.equal(fixture.app.getRuntime('s1').load, 'idle');
  assert.equal(fixture.app.getRuntime('s1').error ?? '', '');
  await fixture.advance(1000);
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
  // The session page calls this again once connected
  const loading = fixture.app.ensureSessionLoaded('s1');
  await fixture.settleHost();
  await loading;
  assert.equal(fixture.app.isSessionOpened('s1'), true);
});

test('manual retry does not restart a connection in progress, but skips the backoff wait', async () => {
  const fixture = documentFixture();
  fixture.heldMethods.add('peer_attach');
  await fixture.connect();
  assert.equal(fixture.app.agentdeckStore.connection, 'attaching');
  await fixture.app.refreshSessions();
  fixture.app.retrySessionLoad('s1');
  await tick();
  assert.equal(fixture.sockets.length, 1);
  assert.equal(fixture.sockets[0].readyState, fixture.sockets[0].constructor.OPEN);

  fixture.heldMethods.clear();
  await fixture.settleHost();
  fixture.sockets.at(-1).close();
  await fixture.advance(1000);
  fixture.sockets.at(-1).close();
  await tick();
  assert.equal(fixture.app.agentdeckStore.connection, 'reconnecting');
  await fixture.app.refreshSessions();
  await tick();
  assert.equal(fixture.sockets.length, 3, 'connects without waiting for the backoff timer');
  await fixture.app.refreshSessions();
  await tick();
  assert.equal(fixture.sockets.length, 3);
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
});

test('opening a session skips close; a timed-out open can be retried and ignores stale replies', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  fixture.heldMethods.add('agent_session_open');
  const first = fixture.app.ensureSessionLoaded('s1');
  await fixture.settleHost();
  assert.equal(
    fixture.requests.some((request) => request.payload.method === 'agent_session_close'),
    false,
  );
  const oldOpen = fixture.requests.find((request) => request.payload.method === 'agent_session_open');
  await fixture.advance(65_000);
  await first;
  assert.match(fixture.app.getRuntime('s1').error, /Loading session timed out/);
  assert.equal(
    Object.values(fixture.app.sessionsStore.runtimes).filter((runtime) => runtime.load === 'loading').length,
    0,
  );
  assert.equal(
    outbox(fixture).some((request) => request.payload.id === oldOpen.payload.id),
    false,
  );
  fixture.heldMethods.delete('agent_session_open');
  const retry = fixture.app.retrySessionLoad('s1');
  fixture.reply(oldOpen, { sessionId: 'stale' });
  await fixture.settleHost();
  await retry;
  assert.equal(fixture.app.isSessionOpened('s1'), true);
});

test('directory and session-list requests end at their deadlines, while an accepted turn runs without a short deadline', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  const cwd = fixture.app.agentApi.browseFiles('');
  const cwdRejected = assert.rejects(cwd, /Reading directory timed out/);
  await fixture.advance(15_000);
  await cwdRejected;
  fixture.heldMethods.add('agent_session_list');
  const list = fixture.app.refreshSessions();
  await fixture.settleHost();
  await fixture.advance(65_000);
  await list;
  assert.equal(fixture.app.sessionsStore.sessionsLoading, false);
  assert.match(fixture.app.sessionsStore.sessionsError, /Reading session list timed out/);
  fixture.app.sendPrompt('s1', 'long task');
  await tick();
  fixture.reply(fixture.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  await tick();
  await fixture.advance(120_000);
  assert.equal(fixture.app.isTurnRunning('s1'), true);
});

test('RPC settles asynchronous send failures and clears timers on completion/rejectAll', async () => {
  const fixture = documentFixture();
  const { RpcPeer } = fixture.rpc;
  const options = { timeoutMs: 10, timeoutMessage: 'timeout' };
  const failed = new RpcPeer(async () => {
    throw new Error('enqueue failed');
  });
  await assert.rejects(failed.call('test', {}, undefined, options), /enqueue failed/);
  assert.equal(fixture.timers.size, 0);
  const sent = [];
  const peer = new RpcPeer((message) => {
    sent.push(message);
  });
  const done = peer.call('test', {}, undefined, options);
  peer.dispatch({ id: sent[0].id, result: true });
  assert.equal(await done, true);
  assert.equal(fixture.timers.size, 0);
  const pending = peer.call('test', {}, undefined, options);
  const rejected = assert.rejects(pending, /reset/);
  peer.rejectAll(new Error('reset'));
  await rejected;
  assert.equal(fixture.timers.size, 0);
});

test('RPC timeout restarts on each streamed event', async () => {
  const fixture = documentFixture();
  const { RpcPeer } = fixture.rpc;
  const sent = [];
  const peer = new RpcPeer((message) => {
    sent.push(message);
  });
  const events = [];
  const done = peer.call('test', {}, (event) => events.push(event), { timeoutMs: 100, timeoutMessage: 'timeout' });
  await fixture.advance(80);
  peer.dispatch({ id: sent[0].id, event: 1 });
  await fixture.advance(80);
  peer.dispatch({ id: sent[0].id, event: 2 });
  await fixture.advance(80);
  peer.dispatch({ id: sent[0].id, result: true });
  assert.equal(await done, true);
  assert.deepEqual(events, [1, 2]);
  assert.equal(fixture.timers.size, 0);
  const stalled = peer.call('test', {}, () => {}, { timeoutMs: 100, timeoutMessage: 'timeout' });
  const rejected = assert.rejects(stalled, /timeout/);
  peer.dispatch({ id: sent[1].id, event: 1 });
  await fixture.advance(100);
  await rejected;
});

test('a failing event handler fails its call instead of the transport', async () => {
  const fixture = documentFixture();
  const { RpcPeer } = fixture.rpc;
  const sent = [];
  const peer = new RpcPeer((message) => {
    sent.push(message);
  });
  const asyncCall = peer.call('test', {}, async () => {
    throw new Error('async handler');
  });
  const asyncRejected = assert.rejects(asyncCall, /async handler/);
  await peer.dispatch({ id: sent[0].id, event: 1 });
  await asyncRejected;
  const syncCall = peer.call('test', {}, () => {
    throw new Error('sync handler');
  });
  const syncRejected = assert.rejects(syncCall, /sync handler/);
  await peer.dispatch({ id: sent[1].id, event: 1 });
  await syncRejected;
});

test('new attach may update peer ID and late replies cannot overwrite it', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  fixture.heldMethods.add('peer_attach');
  fixture.transport.reconnectTransport(true);
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  const oldAttach = fixture.requests.at(-1);
  fixture.transport.reconnectTransport(true);
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  const attach = fixture.requests.at(-1);
  fixture.deliver({ id: attach.payload.id, result: { peerId: 7 }, peerId: 7 });
  await tick();
  assert.equal(fixture.transport.getPeerId(), 7);
  fixture.deliver({ id: oldAttach.payload.id, result: { peerId: 1 }, peerId: 1 });
  await tick();
  assert.equal(fixture.transport.getPeerId(), 7);
});

test('another peer cannot end our session after attach completes', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  fixture.deliver({ method: 'agent_session_ended', params: { agent: 'codex', sessionId: 's1' }, peerId: 2 });
  await tick();
  assert.equal(fixture.app.isSessionOpened('s1'), true);
  fixture.deliver({ method: 'agent_session_ended', params: { agent: 'codex', sessionId: 's1' }, peerId: 1 });
  await tick();
  assert.equal(fixture.app.isSessionOpened('s1'), false);
});

test('a disposed client cannot advance the cursor or reconnect under a new pairing', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  const oldSocket = fixture.sockets.at(-1);
  oldSocket.frame({ type: 'message', sequence: 9999, message_id: 'old', payload: { method: 'host_reconnected' } });
  fixture.app.saveSettings({ relayId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', agent: 'codex' });
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  assert.equal(fixture.relayState().routeId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assert.notEqual(fixture.relayState().lastReceived, 9999);
  const socketCount = fixture.sockets.length;
  await fixture.advance(12_000);
  assert.equal(fixture.sockets.length, socketCount);
});

const attachMissingSkills = async (fixture) => {
  fixture.heldMethods.add('peer_attach');
  await fixture.connect();
  const attach = fixture.requests.find((request) => request.payload.method === 'peer_attach');
  assert.equal(attach.payload.params.skills.hash, 'test');
  assert.ok(Array.isArray(attach.payload.params.skills.enabled));
  fixture.reply(attach, { peerId: 1, customAgents: [], skillsMissing: true });
  await tick();
  const install = fixture.requests.find((request) => request.payload.method === 'skills_install');
  assert.deepEqual(install.payload.params, { hash: 'test', files: {} });
  assert.notEqual(fixture.app.agentdeckStore.connection, 'connected');
  return install;
};

test('a host missing the skills gets them before the connection counts as connected', async () => {
  const fixture = documentFixture();
  const install = await attachMissingSkills(fixture);
  fixture.reply(install, {});
  await tick();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
});

test('a failed skills install still connects', async () => {
  const fixture = documentFixture();
  const install = await attachMissingSkills(fixture);
  const error = console.error;
  console.error = () => {};
  fixture.deliver({ id: install.payload.id, error: 'disk full', peerId: 1 });
  await tick();
  console.error = error;
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
});

test('skills changed while an attach is on its way are declared again', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  const declared = () =>
    fixture.requests.filter((request) => request.payload.method === 'peer_attach').map((r) => r.payload.params.skills);
  fixture.heldMethods.add('peer_attach');
  fixture.app.setSkillEnabled('chart', false);
  await tick();
  fixture.app.setSkillEnabled('map', false);
  await tick();
  const held = fixture.requests.at(-1);
  assert.ok(held.payload.params.skills.enabled.includes('map'));
  fixture.heldMethods.clear();
  fixture.reply(held, { peerId: 1 });
  await fixture.settleHost();
  assert.ok(!declared().at(-1).enabled.includes('map'));
  assert.ok(!declared().at(-1).enabled.includes('chart'));
});

test('enabling a skill with a prerequisite enables both and pending creation waits for skill sync', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  assert.equal(fixture.app.agentdeckStore.skillsReady, true);

  fixture.app.setSkillEnabled('preview', false);
  await fixture.settleHost();
  assert.equal(fixture.app.isSkillEnabled('preview'), false);
  assert.equal(fixture.app.isSkillEnabled('app'), false);

  fixture.heldMethods.add('peer_attach');
  fixture.app.setSkillEnabled('app', true);
  assert.equal(fixture.app.isSkillEnabled('preview'), true);
  assert.equal(fixture.app.isSkillEnabled('app'), true);
  await tick();

  const pending = fixture.app.createPendingSession({ agent: 'codex', cwd: '/home/user' });
  const promoting = fixture.app.promotePendingSession(pending, 'build app');
  await tick();
  assert.equal(
    fixture.requests.some((request) => request.payload.method === 'agent_session_create'),
    false,
    'session creation must wait until the in-flight skill sync finishes',
  );

  const held = fixture.requests.findLast((request) => request.payload.method === 'peer_attach');
  fixture.heldMethods.clear();
  fixture.reply(held, { peerId: 1 });
  await fixture.settleHost();
  const created = await promoting;
  assert.ok(created);
  assert.equal(
    fixture.requests.some((request) => request.payload.method === 'agent_session_create'),
    true,
  );
});

test('foreground and online skip reconnect backoff while reconnecting, but ignore hidden and preempted', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  fixture.sockets.at(-1).close();
  await fixture.advance(1000);
  fixture.sockets.at(-1).close();
  await tick();
  assert.equal(fixture.app.agentdeckStore.connection, 'reconnecting');
  assert.equal(fixture.sockets.length, 2);

  fixture.document.visibilityState = 'hidden';
  fixture.document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(fixture.sockets.length, 2, 'hidden does not trigger reconnect');

  fixture.document.visibilityState = 'visible';
  fixture.document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(fixture.sockets.length, 3, 'visible skips backoff wait');

  fixture.sockets.at(-1).close();
  await tick();
  assert.equal(fixture.app.agentdeckStore.connection, 'reconnecting');
  fixture.window.dispatchEvent(new Event('online'));
  await tick();
  assert.equal(fixture.sockets.length, 4, 'online skips backoff wait');

  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  fixture.sockets.at(-1).frame({ type: 'error', message: 'connection_replaced: another tab' });
  await tick();
  assert.equal(fixture.app.agentdeckStore.connection, 'preempted');
  fixture.window.dispatchEvent(new Event('online'));
  fixture.document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(fixture.sockets.length, 4, 'preempted does not auto-reconnect on resume');
});

test('timed-out peer_attach retries with backoff when host is online, and stops if host goes offline', async () => {
  const fixture = documentFixture();
  fixture.heldMethods.add('peer_attach');
  await fixture.app.startApp();
  fixture.sockets.at(-1).open(['host']);
  await fixture.settleHost();
  assert.equal(attaches(fixture), 1);

  await fixture.advance(10_000);
  assert.equal(fixture.app.agentdeckStore.connection, 'unavailable');
  await fixture.advance(2999);
  assert.equal(attaches(fixture), 1);
  await fixture.advance(1);
  assert.equal(fixture.app.agentdeckStore.connection, 'attaching');
  assert.equal(attaches(fixture), 2);

  await fixture.advance(10_000);
  assert.equal(fixture.app.agentdeckStore.connection, 'unavailable');
  // Second backoff is 6s; host leaving cancels the pending retry.
  fixture.sockets.at(-1).frame({ type: 'peer_disconnected', device_id: 'host' });
  await tick();
  await fixture.advance(30_000);
  assert.equal(attaches(fixture), 2, 'offline host cancels pending attach retry');

  // Resume while host is explicitly offline does not send peer_attach.
  fixture.window.dispatchEvent(new Event('online'));
  fixture.document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(attaches(fixture), 2);

  // Host coming back online resets backoff and attaches cleanly.
  fixture.heldMethods.clear();
  fixture.sockets.at(-1).frame({ type: 'peer_connected', device_id: 'host' });
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
  assert.equal(attaches(fixture), 3);
});

test('resume immediately retries timed-out peer_attach; without presence automatic retries are bounded', async () => {
  const fixture = documentFixture();
  fixture.heldMethods.add('peer_attach');
  await fixture.connect();
  assert.equal(attaches(fixture), 1);

  await fixture.advance(10_000);
  assert.equal(fixture.app.agentdeckStore.connection, 'unavailable');
  // Resume retries immediately without waiting for the 3s timer.
  fixture.document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(fixture.app.agentdeckStore.connection, 'attaching');
  assert.equal(attaches(fixture), 2);

  // Without presence, automatic retries stop after 3 attempts (3s, 6s, 12s).
  await fixture.advance(10_000);
  await fixture.advance(3_000);
  assert.equal(attaches(fixture), 3);
  await fixture.advance(10_000);
  await fixture.advance(6_000);
  assert.equal(attaches(fixture), 4);
  await fixture.advance(10_000);
  await fixture.advance(12_000);
  assert.equal(attaches(fixture), 5);
  await fixture.advance(10_000);
  await fixture.advance(60_000);
  assert.equal(attaches(fixture), 5, 'bounded automatic retries without presence');

  // Succeeding on resume connects normally.
  fixture.heldMethods.clear();
  fixture.window.dispatchEvent(new Event('online'));
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
});

test('invalidated in-flight peer_attach is withdrawn from outbox instead of replayed on reconnect', async () => {
  const fixture = documentFixture();
  fixture.heldMethods.add('peer_attach');
  fixture.heldStoredMethods.add('peer_attach');
  await fixture.app.startApp();
  fixture.sockets.at(-1).open(['host']);
  await fixture.settleHost();
  const firstAttach = fixture.requests.find((request) => request.payload.method === 'peer_attach');
  assert.equal(outbox(fixture).length, 1);

  // Host replaces its connection: old attach is withdrawn before the new attach is sent.
  fixture.sockets.at(-1).frame({ type: 'peer_connected', device_id: 'host', replaced: true });
  await tick();
  assert.equal(
    outbox(fixture).some((item) => item.payload.id === firstAttach.payload.id),
    false,
    'superseded attach is withdrawn from outbox',
  );
  assert.equal(outbox(fixture).length, 1);

  // Relay drops mid-attach: in-flight attach is withdrawn so reconnect does not replay it alongside the fresh attach.
  const secondAttach = fixture.requests.at(-1);
  fixture.sockets.at(-1).close();
  await tick();
  assert.equal(
    outbox(fixture).some((item) => item.payload.id === secondAttach.payload.id),
    false,
    'dropped attach is withdrawn on disconnect',
  );
});

test('Relay handshake timeout avoids disconnected flicker and backs off retries', async () => {
  const fixture = documentFixture();
  fixture.app.startApp();
  const states = [];
  const off = fixture.transport.addTransportMessageHandler((message) => {
    if (message.type === 'connection') states.push(message.connection);
  });
  await fixture.advance(10_000);
  assert.deepEqual(states, ['reconnecting'], 'timeout transitions straight to reconnecting');

  await fixture.advance(1_000);
  assert.equal(fixture.sockets.length, 2, 'first retry after 1s');

  await fixture.advance(10_000);
  await fixture.advance(1_999);
  assert.equal(fixture.sockets.length, 2, 'second retry backs off to 2s');
  await fixture.advance(1);
  assert.equal(fixture.sockets.length, 3);
  off();
});

test('startTransport with the same relayId applies updated options on reconnect', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  const updatedSkills = { hash: 'v2', enabled: ['chart'], groups: [], load: async () => ({ hash: 'v2', files: {} }) };
  fixture.transport.startTransport(fixture.app.agentdeckStore.settings.relayId, { skills: updatedSkills });
  await tick();
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  const lastAttach = fixture.requests.findLast((request) => request.payload.method === 'peer_attach');
  assert.equal(lastAttach.payload.params.skills.hash, 'v2');
});
