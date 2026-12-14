import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentFixture, tick } from './helpers/app-fixture.mjs';

async function running() {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  fixture.app.sendPrompt('s1', 'Review permissions');
  await tick();
  fixture.reply(fixture.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  await tick();
  return fixture;
}

for (const outcome of ['completed', 'failed']) {
  test(`a ${outcome} task dismisses its pending permission and allows a new task`, async () => {
    const f = await running();
    f.deliver({
      method: 'agent_permission_request',
      peerId: 1,
      params: {
        agent: 'codex',
        sessionId: 's1',
        requestId: 'p1',
        options: [{ optionId: 'allow', name: 'Allow' }],
      },
    });
    await tick();
    assert.ok(f.app.getRuntime('s1').permission);
    if (outcome === 'failed') f.emitEvent('s1', { event: 'turn_ended', error: 'Agent stopped' });
    else f.emitTurnAnswer('s1', 'Done');
    await tick();
    assert.equal(f.app.getRuntime('s1').permission, undefined);
    // The host settles the request with the turn; nothing is answered.
    assert.equal(
      f.requests.find((request) => request.payload.method === 'agent_user_input_respond'),
      undefined,
    );
    assert.equal(f.app.runningSessionIds().length, 0);
    assert.equal(f.app.sendPrompt('s1', 'Next task'), true);
    await tick();
    f.reply(f.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
    f.emitTurnAnswer('s1', 'Next answer');
    await tick();
    assert.equal(f.app.getMessages('s1').at(-1).text, 'Next answer');
  });
}

test('cancelling an unknown remote task shows the reset recovery path', async () => {
  const f = await running();
  f.app.cancelTurn('s1');
  await tick();
  const cancel = f.requests.at(-1);
  assert.equal(cancel.payload.method, 'agent_prompt_cancel');
  f.reply(cancel, { cancelled: false });
  await tick();
  f.app.hardResetApp();
  const fresh = documentFixture(f);
  await fresh.connect();
  await fresh.openSession();
  assert.equal(fresh.app.sendPrompt('s1', 'Recovered task'), true);
  await tick();
  fresh.reply(fresh.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  fresh.emitTurnAnswer('s1', 'Recovered');
  await tick();
  assert.equal(fresh.app.runningSessionIds().length, 0);
});

test('completed responses stay unread across list refreshes until read or a new prompt starts', async () => {
  const f = await running();
  assert.equal(Object.values(f.app.sessionsStore.runtimes).filter((runtime) => runtime.unread).length, 0);
  f.emitTurnAnswer('s1', 'Done');
  await tick();
  assert.ok(Boolean(f.app.getRuntime('s1').unread));

  const refresh = f.app.refreshSessions();
  await f.settleHost();
  await refresh;
  assert.ok(Boolean(f.app.getRuntime('s1').unread));

  f.app.updateRuntime('s1', { unread: false });
  assert.equal(Object.values(f.app.sessionsStore.runtimes).filter((runtime) => runtime.unread).length, 0);
  assert.equal(f.app.sendPrompt('s1', 'Next task'), true);
  await tick();
  f.reply(f.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  f.emitTurnAnswer('s1', 'Next answer');
  await tick();
  assert.ok(Boolean(f.app.getRuntime('s1').unread));
  assert.equal(f.app.sendPrompt('s1', 'One more task'), true);
  assert.equal(Object.values(f.app.sessionsStore.runtimes).filter((runtime) => runtime.unread).length, 0);
});

for (const outcome of ['failed', 'cancelled', 'ended']) {
  test(`${outcome} responses do not create an unread completion reminder`, async () => {
    const f = await running();
    if (outcome === 'failed') {
      f.emitEvent('s1', { event: 'turn_ended', error: 'Agent stopped' });
    } else if (outcome === 'cancelled') {
      f.app.cancelTurn('s1');
      await tick();
      f.reply(f.requests.at(-1), { cancelled: true });
      f.emitEvent('s1', { event: 'turn_ended', stopReason: 'cancelled' });
    } else {
      f.deliver({ method: 'agent_session_ended', params: { agent: 'codex', sessionId: 's1' } });
    }
    await tick();
    assert.equal(f.app.runningSessionIds().length, 0);
    assert.equal(Object.values(f.app.sessionsStore.runtimes).filter((runtime) => runtime.unread).length, 0);
  });
}

test('unread state persists via daemon across cold restarts and syncs across devices', async () => {
  const f = await running();
  f.emitTurnAnswer('s1', 'Done');
  await tick();
  assert.equal(Boolean(f.app.getRuntime('s1').unread), true);

  // Cold restart with ackHead: true restores unread from daemon's agent_session_list.
  const fresh = documentFixture(f);
  await fresh.connect();
  assert.equal(Boolean(fresh.app.getRuntime('s1').unread), true);

  // Marking read sends agent_session_set_unread to daemon and persists across reload.
  fresh.app.setSessionUnread('s1', false);
  await fresh.settleHost();
  const req = fresh.requests.findLast((r) => r.payload.method === 'agent_session_set_unread');
  assert.deepEqual(req?.payload.params, { agent: 'codex', sessionId: 's1', unread: false });
  assert.equal(Boolean(fresh.app.getRuntime('s1').unread), false);

  const afterRead = documentFixture(fresh);
  await afterRead.connect();
  assert.equal(Boolean(afterRead.app.getRuntime('s1').unread), false);

  // Remote device broadcast updates unread immediately.
  afterRead.deliver({
    method: 'agent_session_unread',
    peerId: 1,
    params: { agent: 'codex', sessionId: 's1', unread: true },
  });
  await tick();
  assert.equal(Boolean(afterRead.app.getRuntime('s1').unread), true);
});

test('marking a session read while disconnected flushes on reconnect without being clobbered by refresh', async () => {
  const f = await running();
  f.emitTurnAnswer('s1', 'Done');
  await tick();
  assert.equal(Boolean(f.app.getRuntime('s1').unread), true);

  // Drop the connection, mark read locally while offline, then reconnect.
  f.sockets.at(-1).close();
  await tick();
  assert.notEqual(f.app.agentdeckStore.connection, 'connected');
  f.app.setSessionUnread('s1', false);
  assert.equal(Boolean(f.app.getRuntime('s1').unread), false);

  f.transport.reconnectTransport(true);
  await tick();
  f.sockets.at(-1).open();
  await f.settleHost();

  const req = f.requests.findLast((r) => r.payload.method === 'agent_session_set_unread');
  assert.deepEqual(req?.payload.params, { agent: 'codex', sessionId: 's1', unread: false });
  assert.equal(Boolean(f.app.getRuntime('s1').unread), false);
  assert.equal(f.host.unreadSessions.has('s1'), false);
});

test('replaying a turn that finished while disconnected marks unread so the page can clear daemon state', async () => {
  const f = await running();
  f.sockets.at(-1).close();
  await tick();

  // While disconnected, the turn completes on the daemon; hold agent_session_open and reply with replayed turn_ended.
  f.heldMethods.add('agent_session_open');
  f.heldMethods.add('agent_active_sessions');
  f.transport.reconnectTransport(true);
  await tick();
  f.sockets.at(-1).open();
  await f.settleHost();

  const opening = f.app.ensureSessionLoaded('s1', { force: true });
  await tick();
  const openReq = f.requests.findLast((r) => r.payload.method === 'agent_session_open');
  f.deliver({
    id: openReq.payload.id,
    peerId: 1,
    event: {
      events: [
        {
          seq: 2,
          event: 'session_update',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Offline answer' } },
        },
        { seq: 3, event: 'turn_ended', stopReason: 'end_turn' },
      ],
    },
  });
  f.reply(openReq, {
    agent: 'codex',
    sessionId: 's1',
    epoch: 'ep-1',
    seq: 3,
    running: false,
    userInputs: [],
    fullReplay: false,
    freshLoad: false,
  });
  await opening;

  assert.equal(f.app.isTurnRunning('s1'), false);
  assert.equal(Boolean(f.app.getRuntime('s1').unread), true);
});

test('pending permission requests expose active permission status for session list items', async () => {
  const f = await running();
  assert.equal(Object.keys(f.app.sessionsStore.runtimes).filter((id) => f.app.getRuntime(id).permission).length, 0);
  f.deliver({
    method: 'agent_permission_request',
    peerId: 1,
    params: {
      agent: 'codex',
      sessionId: 's1',
      requestId: 'p1',
      options: [{ optionId: 'allow', name: 'Allow' }],
    },
  });
  await tick();
  assert.deepEqual(
    Object.keys(f.app.sessionsStore.runtimes).filter((id) => f.app.getRuntime(id).permission),
    ['s1'],
  );
  assert.equal(f.app.isTurnRunning('s1'), true);

  f.app.resolvePermission('s1', 'allow');
  await tick();
  assert.equal(Object.keys(f.app.sessionsStore.runtimes).filter((id) => f.app.getRuntime(id).permission).length, 0);
  assert.equal(f.app.isTurnRunning('s1'), true);
});

test('createSession and openSession pass remote_app panelContext', async () => {
  const f = documentFixture();
  await f.connect();
  await f.openSession();
  const openReq = f.requests.find((r) => r.payload.method === 'agent_session_open');
  assert.ok(openReq);
  assert.deepEqual(openReq.payload.params.panelContext, { surface: 'remote_app' });

  const pendingSession = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  const creating = f.app.promotePendingSession(pendingSession, 'First task');
  await f.settleHost();
  await creating;
  const createReq = f.requests.find((r) => r.payload.method === 'agent_session_create');
  assert.ok(createReq);
  assert.deepEqual(createReq.payload.params.panelContext, { surface: 'remote_app' });
});

test('pending sessions are independent, so discarding one keeps the next', async () => {
  const f = documentFixture();
  await f.connect();
  const first = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  const next = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  assert.notEqual(first.sessionId, next.sessionId);
  f.app.discardPendingSession(first.sessionId);
  assert.equal(f.app.getSession(first.sessionId), undefined);
  assert.equal(f.app.getSession(next.sessionId)?.pendingCreation, true);
});

test('a creation cancelled and sent again keeps only the later turn', async () => {
  const f = documentFixture();
  await f.connect();
  f.heldMethods.add('agent_session_create');
  const pendingSession = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  const cancelled = f.app.promotePendingSession(pendingSession, 'First try');
  await tick();
  f.app.cancelTurn(pendingSession.sessionId);
  const resent = f.app.promotePendingSession(pendingSession, 'Second try');
  await tick();
  const [firstCreate, secondCreate] = f.requests.filter((r) => r.payload.method === 'agent_session_create');
  f.heldMethods.clear();

  f.reply(firstCreate, { sessionId: 'stale', agent: 'codex', epoch: 'ep-stale', seq: 0 });
  assert.equal(await cancelled, null);
  await f.settleHost();
  assert.equal(
    f.requests.findLast((r) => r.payload.method === 'agent_session_close').payload.params.sessionId,
    'stale',
  );
  assert.equal(f.app.isTurnRunning(pendingSession.sessionId), true);

  f.reply(secondCreate, { sessionId: 'created', agent: 'codex', epoch: 'ep-created', seq: 0 });
  assert.equal((await resent).sessionId, 'created');
  await tick();
  const prompts = f.requests.filter((r) => r.payload.method === 'agent_prompt');
  assert.deepEqual(
    prompts.map((r) => r.payload.params.prompt),
    ['Second try'],
  );
});

test('an expired agent login shows a sign-in hint instead of the agent error', async () => {
  const f = await running();
  f.emitEvent('s1', { event: 'turn_ended', error: 'Authentication required', code: 'auth_required' });
  await tick();
  assert.equal(
    f.app.getRuntime('s1').error,
    'The agent needs you to sign in on your computer. Sign in with its CLI, then send again.',
  );

  assert.equal(f.app.sendPrompt('s1', 'Retry'), true);
  await tick();
  f.reply(f.requests.at(-1), { ok: true, agent: 'codex', sessionId: 's1' });
  f.emitEvent('s1', { event: 'turn_ended', error: 'Agent stopped' });
  await tick();
  assert.equal(f.app.getRuntime('s1').error, 'Agent stopped');
});

test('auth_required on list and create shows the sign-in hint', async () => {
  const f = documentFixture();
  await f.connect();

  f.heldMethods.add('agent_session_list');
  const listing = f.app.refreshSessions();
  await tick();
  const listReq = f.requests.findLast((r) => r.payload.method === 'agent_session_list');
  f.deliver({ id: listReq.payload.id, error: 'Authentication required', code: 'auth_required' });
  await listing;
  assert.equal(
    f.app.sessionsStore.sessionsError,
    'The agent needs you to sign in on your computer. Sign in with its CLI, then send again.',
  );

  f.heldMethods.delete('agent_session_list');
  const retry = f.app.refreshSessions();
  await f.settleHost();
  await retry;
  assert.equal(f.app.sessionsStore.sessionsError, '');

  const pending = f.app.createPendingSession({ agent: 'cursor', cwd: '/repo' });
  f.heldMethods.add('agent_session_create');
  const creating = f.app.promotePendingSession(pending, 'Hello');
  await tick();
  const createReq = f.requests.findLast((r) => r.payload.method === 'agent_session_create');
  f.deliver({ id: createReq.payload.id, error: 'Authentication required', code: 'auth_required' });
  assert.equal(await creating, null);
  assert.equal(
    f.app.getRuntime(pending.sessionId).error,
    'The agent needs you to sign in on your computer. Sign in with its CLI, then send again.',
  );

  // Remote login succeeding clears auth errors and refreshes the active agent's list.
  f.deliver({ method: 'auth_state', params: { id: 'cursor', agent: 'cursor', status: 'succeeded' } });
  await tick();
  assert.equal(f.app.getRuntime(pending.sessionId).error, '');
  assert.equal(f.app.getRuntime(pending.sessionId).authMethods, undefined);
});

test('startApp removes legacy agentdeck.meta.v1 from localStorage', async () => {
  const seed = documentFixture();
  seed.localStorage.setItem('agentdeck.meta.v1', JSON.stringify(['s1']));

  const f = documentFixture(seed);
  await f.connect();
  assert.equal(f.localStorage.getItem('agentdeck.meta.v1'), null);
});
