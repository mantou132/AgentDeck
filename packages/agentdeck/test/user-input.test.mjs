import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentFixture, tick } from './helpers/app-fixture.mjs';

const plain = (value) => JSON.parse(JSON.stringify(value));

// The shape claude-agent-acp builds for `AskUserQuestion` (keys come back sorted from the host).
const askRequest = (requestId = 'r1') => ({
  agent: 'codex',
  sessionId: 's1',
  requestId,
  toolCallId: 'ask',
  mode: 'form',
  message: 'Please answer the following questions.',
  requestedSchema: {
    type: 'object',
    properties: {
      question_0: {
        type: 'string',
        title: 'Cache',
        description: 'Which cache?',
        oneOf: [
          { const: 'Redis', title: 'Redis', description: 'In memory' },
          { const: 'None', title: 'None' },
        ],
      },
      question_0_custom: { type: 'string', title: 'Other' },
      question_1: { type: 'array', title: 'Targets', items: { anyOf: [{ const: 'iOS' }, { const: 'Android' }] } },
      question_1_custom: { type: 'string', title: 'Other' },
    },
  },
});

async function running() {
  const fixture = documentFixture();
  await fixture.connect();
  await fixture.openSession();
  fixture.app.sendPrompt('s1', 'Plan the cache');
  await tick();
  return fixture;
}

test('questions pair each select with its custom answer field', () => {
  const { app } = documentFixture();
  const questions = plain(app.getElicitationQuestions(askRequest()));
  assert.deepEqual(
    questions.map(({ select, input }) => [select.key, select.kind, input.key]),
    [
      ['question_0', 'single', 'question_0_custom'],
      ['question_1', 'multi', 'question_1_custom'],
    ],
  );
  assert.deepEqual(questions[0].select.choices[0], { value: 'Redis', title: 'Redis', description: 'In memory' });
  assert.equal(questions[1].select.choices[1].title, 'Android');
});

test('content keeps filled fields and waits for required ones', () => {
  const { app } = documentFixture();
  const questions = app.getElicitationQuestions(askRequest());
  assert.equal(app.getElicitationContent(questions, {}), undefined);
  assert.equal(app.getElicitationContent(questions, { question_1: [], question_0_custom: '  ' }), undefined);
  assert.deepEqual(
    plain(
      app.getElicitationContent(questions, { question_0: 'Redis', question_1: ['iOS'], question_1_custom: ' Web ' }),
    ),
    { question_0: 'Redis', question_1: ['iOS'], question_1_custom: 'Web' },
  );

  const form = app.getElicitationQuestions({
    ...askRequest(),
    requestedSchema: {
      properties: { name: { type: 'string' }, count: { type: 'integer' } },
      required: ['count'],
    },
  });
  assert.equal(app.getElicitationContent(form, { name: 'A' }), undefined);
  assert.deepEqual(plain(app.getElicitationContent(form, { count: '3' })), { count: 3 });
});

test('a question follows the tool call that asked it and splits its process group', () => {
  const { app } = documentFixture();
  const tool = (id) => ({ id, type: 'tool', data: { toolCallId: id, title: id, status: 'completed' } });
  const messages = [{ id: 'user', role: 'user', text: 'Go' }, tool('read'), tool('ask'), tool('write')];
  const asked = { request: askRequest() };
  const other = { request: { ...askRequest('r2'), toolCallId: undefined } };
  const items = app.groupTimelineMessages(messages, true, [other, asked]);
  assert.deepEqual(
    plain(items.map((item) => (item.type === 'group' ? item.group.items.map((i) => i.id) : item.type))),
    ['message', ['read', 'ask'], 'elicitation', ['write'], 'elicitation'],
  );
  assert.equal(items[2].elicitation, asked);
  assert.equal(items[4].elicitation, other);
});

test('a question anchored to the tool that asked it is shown once', () => {
  const { app } = documentFixture();
  const tool = (id) => ({ id, type: 'tool', data: { toolCallId: id, title: id, status: 'completed' } });
  const messages = [{ id: 'user', role: 'user', text: '?' }, tool('ask')];
  const asked = { request: askRequest(), anchorId: 'ask' };
  const items = app.groupTimelineMessages(messages, true, [asked]);
  assert.deepEqual(plain(items.map((item) => item.type)), ['message', 'group', 'elicitation']);
});

test('a question without a tagged tool call stays where it arrived', () => {
  const { app } = documentFixture();
  const tool = (id) => ({ id, type: 'tool', data: { toolCallId: id, title: id, status: 'completed' } });
  const messages = [
    { id: 'user', role: 'user', text: 'Go' },
    tool('ask'),
    { id: 'reply', role: 'agent', text: 'Working on it' },
  ];
  const anchored = {
    request: { ...askRequest('r3'), toolCallId: undefined },
    anchorId: 'ask',
    response: { action: 'accept', content: { question_0: 'Redis' } },
  };
  const items = app.groupTimelineMessages(messages, false, [anchored]);
  assert.deepEqual(
    plain(items.map((item) => (item.type === 'group' ? item.group.items.map((i) => i.id) : item.type))),
    ['message', ['ask'], 'elicitation', 'message'],
  );
});

test('after replay only unanswered questions with no matching message or tool go last', () => {
  const { app } = documentFixture();
  const messages = [
    { id: 'replayed', role: 'agent', text: 'Checking' },
    { id: 'next', role: 'user', text: 'Continue' },
  ];
  const answered = { request: askRequest(), anchorId: 'old', response: { action: 'accept' } };
  const pending = { request: askRequest('r2'), anchorId: 'old' };
  const items = app.groupTimelineMessages(messages, true, [answered, pending]);
  assert.deepEqual(plain(items.map((item) => item.type)), ['message', 'message', 'elicitation']);
  assert.equal(items.at(-1).elicitation, pending);
});

test('a question records where it arrived and keeps it when answered or cancelled', async () => {
  const f = await running();
  f.deliver({
    method: 'agent_elicitation_request',
    peerId: 1,
    params: { ...askRequest(), toolCallId: undefined },
  });
  await tick();
  const [elicitation] = f.app.getRuntime('s1').elicitations;
  assert.equal(elicitation.anchorId, f.app.getMessages('s1').at(-1).id);

  const answering = f.app.answerElicitation(elicitation.request, {
    action: 'accept',
    content: { question_0: 'Redis' },
  });
  await tick();
  assert.equal(f.app.getRuntime('s1').elicitations[0].anchorId, elicitation.anchorId);
  const respond = f.requests.findLast((request) => request.payload.method === 'agent_user_input_respond');
  f.reply(respond, { ok: true });
  await answering;

  f.emitTurnAnswer('s1', 'Done');
  await tick();
  assert.equal(f.app.getRuntime('s1').elicitations[0].anchorId, elicitation.anchorId);
});

const permissionRequest = (requestId = 'p1') => ({
  agent: 'codex',
  sessionId: 's1',
  requestId,
  toolCall: { title: 'Run tests' },
  options: [{ optionId: 'allow', name: 'Allow' }],
});

test('a question of a running turn is shown once, answered through the host and settled with the turn', async () => {
  const f = await running();
  const prompt = f.requests.find((request) => request.payload.method === 'agent_prompt');
  f.reply(prompt, { ok: true, agent: 'codex', sessionId: 's1' });
  for (let i = 0; i < 2; i++) f.deliver({ method: 'agent_elicitation_request', peerId: 1, params: askRequest() });
  await tick();
  assert.equal(f.app.getRuntime('s1').elicitations.length, 1);

  const answering = f.app.answerElicitation(f.app.getRuntime('s1').elicitations[0].request, {
    action: 'accept',
    content: { question_0: 'Redis' },
  });
  await tick();
  assert.equal(f.app.getRuntime('s1').elicitations[0].response.action, 'accept');
  const respond = f.requests.find((request) => request.payload.method === 'agent_user_input_respond');
  assert.deepEqual(plain(respond.payload.params), {
    agent: 'codex',
    sessionId: 's1',
    requestId: 'r1',
    response: { action: 'accept', content: { question_0: 'Redis' } },
  });
  f.deliver({ id: respond.payload.id, peerId: 1, error: 'The request is no longer pending' });
  await answering;
  assert.equal(f.app.getRuntime('s1').elicitations[0].response, undefined, 'answerable again when not taken');

  f.emitTurnAnswer('s1', 'Done');
  await tick();
  assert.equal(f.app.getRuntime('s1').elicitations[0].response.action, 'cancel');
});

test('a permission is answered through the host and comes back when the answer is not taken', async () => {
  const f = await running();
  f.deliver({ method: 'agent_permission_request', peerId: 1, params: permissionRequest() });
  await tick();
  const resolving = f.app.resolvePermission('s1', 'allow');
  assert.equal(f.app.getRuntime('s1').permission, undefined);
  await tick();
  const respond = f.requests.find((request) => request.payload.method === 'agent_user_input_respond');
  assert.deepEqual(plain(respond.payload.params.response), { optionId: 'allow' });
  f.deliver({ id: respond.payload.id, peerId: 1, error: 'Not delivered' });
  await resolving;
  assert.equal(f.app.getRuntime('s1').permission.requestId, 'p1');

  f.app.resolvePermission('s1', null);
  await tick();
  const cancel = f.requests.findLast((request) => request.payload.method === 'agent_user_input_respond');
  assert.deepEqual(plain(cancel.payload.params.response), {});
});

test('agent_user_input_resolved dismisses pending permissions and elicitations answered elsewhere', async () => {
  const f = await running();
  f.deliver({ method: 'agent_elicitation_request', peerId: 1, params: askRequest('r1') });
  f.deliver({ method: 'agent_permission_request', peerId: 1, params: permissionRequest('p1') });
  await tick();
  assert.equal(f.app.getRuntime('s1').elicitations.length, 1);
  assert.equal(f.app.getRuntime('s1').permission.requestId, 'p1');

  f.deliver({
    method: 'agent_user_input_resolved',
    peerId: 1,
    params: { agent: 'codex', sessionId: 's1', requestId: 'p1' },
  });
  f.deliver({
    method: 'agent_user_input_resolved',
    peerId: 1,
    params: { agent: 'codex', sessionId: 's1', requestId: 'r1' },
  });
  await tick();
  assert.equal(f.app.getRuntime('s1').permission, undefined);
  assert.equal(f.app.getRuntime('s1').elicitations.length, 0);
});

for (const [method, params, read] of [
  ['agent_elicitation_request', askRequest(), (app) => app.getRuntime('s1').elicitations[0].request],
  ['agent_permission_request', permissionRequest(), (app) => app.getRuntime('s1').permission],
]) {
  test(`an unanswered ${method} is shown again after the App reloads`, async () => {
    const fixture = await running();
    fixture.deliver({ method, peerId: 1, params });
    await tick();
    const fresh = documentFixture(fixture);
    fresh.heldMethods.add('agent_active_sessions');
    await fresh.connect();
    const query = fresh.requests.find((request) => request.payload.method === 'agent_active_sessions');
    assert.ok(query, 'queries active sessions after connecting');
    fresh.reply(query, {
      sessions: [{ agent: 'codex', sessionId: 's1', cwd: '/tmp' }],
      userInputs: [{ method, params }],
    });
    await fresh.settleHost();
    assert.equal(read(fresh.app).requestId, params.requestId);
  });
}

test('a permission answer tapped while reconnecting waits for the host instead of failing', async () => {
  const f = await running();
  f.deliver({ method: 'agent_permission_request', peerId: 1, params: permissionRequest() });
  await tick();

  f.sockets.at(-1).close();
  await tick();
  assert.equal(f.app.agentdeckStore.connection, 'reconnecting');

  const resolving = f.app.resolvePermission('s1', 'allow');
  await tick();
  assert.equal(f.requests.filter((r) => r.payload.method === 'agent_user_input_respond').length, 0);

  await f.advance(2000);
  f.sockets.at(-1).open();
  await f.settleHost();

  const respond = f.requests.findLast((r) => r.payload.method === 'agent_user_input_respond');
  assert.ok(respond, 'sent after reconnecting');
  f.reply(respond, {});
  await resolving;
  assert.equal(f.app.getRuntime('s1').permission, undefined);
});

test('a permission answer does not time out while the app is hidden and resolves after resuming', async () => {
  const f = await running();
  f.deliver({ method: 'agent_permission_request', peerId: 1, params: permissionRequest() });
  await tick();

  const resolving = f.app.resolvePermission('s1', 'allow');
  await tick();
  const respond = f.requests.findLast((r) => r.payload.method === 'agent_user_input_respond');
  assert.ok(respond);

  f.document.visibilityState = 'hidden';
  f.document.dispatchEvent(new Event('visibilitychange'));
  await f.advance(60_000);
  assert.equal(f.app.getRuntime('s1').permission, undefined, 'still pending while backgrounded');

  f.document.visibilityState = 'visible';
  f.document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  f.reply(respond, {});
  await resolving;
  assert.equal(f.app.getRuntime('s1').permission, undefined);
});
