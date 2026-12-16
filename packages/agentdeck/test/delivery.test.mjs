import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentFixture, tick } from './helpers/app-fixture.mjs';

const outbox = (fixture) => fixture.relayState().outbox;
const reject = async (fixture, request, reason = 'queue_full: pending message count limit reached') => {
  fixture.sockets.at(-1).frame({ type: 'rejected', message_id: request.message_id, reason });
  await tick();
};

test('rejected prompt settles only its call, is not replayed, and can be retried', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  fixture.heldStoredMethods.add('agent_prompt');
  fixture.app.sendPrompt('s1', 'first attempt');
  const cwd = fixture.app.agentApi.browseFiles('/tmp');
  await tick();
  const prompt = fixture.requests.find((request) => request.payload.method === 'agent_prompt');
  const directory = fixture.requests.at(-1);
  await reject(fixture, prompt);
  assert.equal(fixture.app.runningSessionIds().length, 0);
  assert.match(fixture.app.getRuntime('s1').error, /queue is full/i);
  assert.equal(
    outbox(fixture).some((message) => message.messageId === prompt.message_id),
    false,
  );
  fixture.heldStoredMethods.clear();
  fixture.reply(directory, { path: '/tmp', entries: [] });
  assert.equal((await cwd).path, '/tmp');

  fixture.transport.reconnectTransport(true);
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  await fixture.openSession();
  assert.equal(fixture.requests.filter((request) => request.message_id === prompt.message_id).length, 1);
  assert.equal(fixture.app.sendPrompt('s1', 'retry'), true);
  await tick();
  const retry = fixture.requests.at(-1);
  assert.notEqual(retry.message_id, prompt.message_id);
  await reject(fixture, prompt);
  assert.equal(fixture.app.isTurnRunning('s1'), true);
  fixture.reply(retry, { ok: true, agent: 'codex', sessionId: 's1' });
  fixture.emitTurnAnswer('s1', 'done');
  await tick();
  assert.equal(fixture.app.runningSessionIds().length, 0);
  assert.equal(fixture.app.getMessages('s1').at(-1).text, 'done');
});

test('rejected handshake can reconnect without waiting for its deadline', async () => {
  const fixture = documentFixture();
  fixture.heldMethods.add('peer_attach');
  fixture.heldStoredMethods.add('peer_attach');
  await fixture.connect();
  await reject(fixture, fixture.requests.at(-1));
  assert.equal(fixture.app.agentdeckStore.connection, 'unavailable');
  assert.match(fixture.app.agentdeckStore.connectionError, /queue is full/i);
  assert.equal(outbox(fixture).length, 0);
  fixture.heldMethods.clear();
  fixture.heldStoredMethods.clear();
  await fixture.app.refreshSessions();
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
});

test('rejected session list and pending session creation both leave a usable retry path', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  fixture.heldMethods.add('agent_session_list');
  fixture.heldStoredMethods.add('agent_session_list');
  const refresh = fixture.app.refreshSessions();
  await fixture.settleHost();
  const list = fixture.requests.findLast((request) => request.payload.method === 'agent_session_list');
  await reject(fixture, list, 'database temporarily unavailable');
  await refresh;
  assert.equal(fixture.app.sessionsStore.sessionsLoading, false);
  assert.match(fixture.app.sessionsStore.sessionsError, /Relay rejected/i);
  fixture.heldMethods.clear();
  fixture.heldStoredMethods.clear();
  const retry = fixture.app.refreshSessions();
  await fixture.settleHost();
  await retry;
  assert.equal(fixture.app.sessionsStore.sessionsError, '');

  fixture.heldMethods.add('agent_session_create');
  fixture.heldStoredMethods.add('agent_session_create');
  const pendingSession = fixture.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  const creation = fixture.app.promotePendingSession(pendingSession, 'pending session task');
  await tick();
  await reject(fixture, fixture.requests.at(-1));
  assert.equal(await creation, null);
  assert.equal(fixture.app.runningSessionIds().length, 0);
  assert.ok(fixture.app.getSession(pendingSession.sessionId));
  assert.match(fixture.app.getRuntime(pendingSession.sessionId).error, /queue is full/i);
  fixture.heldMethods.clear();
  fixture.heldStoredMethods.clear();
  const created = fixture.app.promotePendingSession(pendingSession, 'pending session task');
  await fixture.settleHost();
  assert.equal((await created).sessionId, 'created');
  fixture.app.discardPendingSession(pendingSession.sessionId);
  const prompt = fixture.requests.at(-1);
  fixture.reply(prompt, { ok: true, agent: 'codex', sessionId: 'created' });
  fixture.emitTurnAnswer('created', 'created and sent', { epoch: 'ep-created' });
  await tick();
  assert.equal(fixture.app.runningSessionIds().length, 0);
});

test('oversized UTF-8 frames fail before enqueue or send and a smaller prompt works', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  const requestCount = fixture.requests.length;
  fixture.app.sendPrompt('s1', '汉'.repeat(Math.ceil((10 * 1024 * 1024) / 3)));
  await tick();
  assert.equal(fixture.requests.length, requestCount);
  assert.equal(outbox(fixture).length, 0);
  assert.equal(fixture.app.runningSessionIds().length, 0);
  assert.match(fixture.app.getRuntime('s1').error, /too large/i);
  assert.equal(fixture.app.sendPrompt('s1', 'smaller prompt'), true);
  await tick();
  fixture.reply(fixture.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  fixture.emitTurnAnswer('s1', 'done');
  await tick();
  assert.equal(fixture.app.runningSessionIds().length, 0);
});

test('local storage failure does not silently strand a prompt', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  const requestCount = fixture.requests.length;
  fixture.indexedDB.fail('agentdeck-relay');
  fixture.app.sendPrompt('s1', 'cannot persist');
  await tick();
  assert.equal(fixture.requests.length, requestCount);
  assert.equal(fixture.app.runningSessionIds().length, 0);
  assert.match(fixture.app.getRuntime('s1').error, /Failed to store pending message/);
  assert.equal(fixture.app.sendPrompt('s1', 'retry'), true);
  await tick();
  fixture.reply(fixture.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  fixture.emitTurnAnswer('s1', 'done');
  await tick();
  assert.equal(fixture.app.runningSessionIds().length, 0);
});

test('WebSocket send failure reaches the prompt and removes its queued message', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  const socket = fixture.sockets.at(-1);
  const send = socket.send.bind(socket);
  socket.send = () => {
    throw new Error('Socket send failed');
  };
  fixture.app.sendPrompt('s1', 'cannot send');
  await tick();
  assert.equal(fixture.app.runningSessionIds().length, 0);
  assert.match(fixture.app.getRuntime('s1').error, /Socket send failed/);
  assert.equal(outbox(fixture).length, 0);
  socket.send = send;
  assert.equal(fixture.app.sendPrompt('s1', 'retry'), true);
  await tick();
  fixture.reply(fixture.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  fixture.emitTurnAnswer('s1', 'done');
  await tick();
  assert.equal(fixture.app.runningSessionIds().length, 0);
});

test('rejected permission reply is visible and reset restores the normal session flow', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  fixture.app.sendPrompt('s1', 'needs permission');
  await tick();
  fixture.heldStoredMethods.add(); // Hold the store ack for the method-less reply to the request.
  fixture.deliver({
    id: 'permission',
    method: 'agent_permission_request',
    params: { agent: 'codex', sessionId: 's1', options: [{ optionId: 'allow', name: 'Allow' }] },
    peerId: 1,
  });
  await tick();
  fixture.app.resolvePermission('s1', 'allow');
  await tick();
  const reply = fixture.requests.find((request) => request.payload.id === 'permission');
  await reject(fixture, reply);
  assert.match(fixture.app.agentdeckStore.connectionError, /Failed to deliver reply/);
  assert.equal(
    outbox(fixture).some((message) => message.messageId === reply.message_id),
    false,
  );
  fixture.app.hardResetApp();
  const fresh = documentFixture(fixture);
  await fresh.connect();
  await fresh.openSession();
  assert.equal(fresh.app.sendPrompt('s1', 'new task'), true);
  await tick();
  fresh.reply(fresh.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  fresh.emitTurnAnswer('s1', 'recovered');
  await tick();
  assert.equal(fresh.app.runningSessionIds().length, 0);
});

test('late rejection after stored or pairing change cannot fail another call', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  fixture.app.sendPrompt('s1', 'already accepted');
  await tick();
  const prompt = fixture.requests.at(-1);
  fixture.sockets.at(-1).frame({ type: 'stored', message_id: prompt.message_id });
  await tick();
  await reject(fixture, prompt);
  assert.equal(fixture.app.isTurnRunning('s1'), true);
  assert.equal(fixture.app.getRuntime('s1').error, '');
  fixture.reply(prompt, { ok: true, agent: 'codex', sessionId: 's1' });
  fixture.emitTurnAnswer('s1', 'done');
  await tick();
  const oldSocket = fixture.sockets.at(-1);
  const cwd = fixture.app.agentApi.browseFiles('/tmp');
  const closed = assert.rejects(cwd, /connection closed/i);
  await tick();
  oldSocket.frame({ type: 'rejected', message_id: fixture.requests.at(-1).message_id, reason: 'queue_full:' });
  fixture.app.saveSettings({ relayId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', agent: 'codex' });
  fixture.sockets.at(-1).open();
  await fixture.settleHost();
  await closed;
  assert.equal(fixture.app.agentdeckStore.connection, 'connected');
  assert.equal(fixture.app.agentdeckStore.connectionError, '');
});

test('file reads skip the outbox and fail at once while the host is offline', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  const read = fixture.app.agentApi.readFile('/tmp/a.txt', '/tmp');
  const browse = fixture.app.agentApi.browseFiles('/tmp');
  await tick();
  const fileRead = fixture.requests.find((request) => request.payload.method === 'file_read');
  const directory = fixture.requests.find((request) => request.payload.method === 'file_browse');
  assert.equal(fileRead.ephemeral, true);
  assert.equal(fileRead.message_id, fileRead.payload.id);
  assert.equal(directory.ephemeral, undefined);
  assert.equal(
    outbox(fixture).some((message) => message.messageId === fileRead.message_id),
    false,
  );
  fixture.sockets.at(-1).frame({ type: 'undeliverable', message_id: fileRead.message_id, reason: 'offline' });
  await assert.rejects(read, /host is not connected/i);
  fixture.reply(directory, { path: '/tmp', entries: [] });
  assert.equal((await browse).path, '/tmp');

  const retry = fixture.app.agentApi.readFile('/tmp/a.txt', '/tmp');
  await tick();
  fixture.reply(fixture.requests.at(-1), { path: '/tmp/a.txt', type: 'text', text: 'ok' });
  assert.equal((await retry).text, 'ok');
});

test('plain image reads arrive as unencrypted binary frames with the bytes and MIME type', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  const read = fixture.app.agentApi.readFile('/tmp/a.png', '/tmp');
  await tick();
  const request = fixture.requests.at(-1);
  const header = Buffer.from(
    JSON.stringify({
      id: request.payload.id,
      peerId: 1,
      result: { path: '/tmp/a.png', type: 'image', mimeType: 'image/png' },
    }),
  );
  const body = Buffer.concat([Buffer.alloc(4), header, Buffer.from([137, 80, 78, 71])]);
  body.writeUInt32BE(header.length);
  const relayHeader = Buffer.from(JSON.stringify({ message_id: 'img-1' }));
  const frame = Buffer.concat([Buffer.alloc(2), relayHeader, body]);
  frame.writeUInt16BE(relayHeader.length);
  fixture.sockets.at(-1).binary(new Uint8Array(frame));
  const file = await read;
  assert.equal(file.mimeType, 'image/png');
  assert.deepEqual([...file.data], [137, 80, 78, 71]);
});
