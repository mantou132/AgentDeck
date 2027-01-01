import assert from 'node:assert/strict';
import { test } from 'node:test';

import { documentFixture, tick } from './helpers/app-fixture.mjs';

async function fixtureWithTools() {
  let page;
  let fixture;
  const open = (sessionId) => {
    page = {
      sessionId,
      agentReady: true,
      agentInputAvailable: true,
      submitAgentPrompt: (prompt, steer) => {
        const { app } = fixture;
        if (!page.agentInputAvailable || app.isTurnRunning(sessionId) !== steer) return false;
        return app.sendPrompt(sessionId, prompt);
      },
    };
  };
  fixture = documentFixture(undefined, {
    navigation: {
      getActiveSessionPage: () => page,
      getOpenSessionId: () => page?.sessionId,
      getOpenTaskId: () => undefined,
      selectSession: open,
      replaceSession: open,
    },
  });
  await fixture.connect();
  await fixture.openSession();
  const tools = new fixture.app.AgentDeckWebMcpToolsElement();
  const signal = new AbortController().signal;
  const call = async (method, ...args) => JSON.parse(JSON.stringify(await tools[method](...args, signal)));
  return { ...fixture, open, getPage: () => page, tools, call };
}

test('WebMCP reads only the visible session and excludes raw tool output and attachments', async () => {
  const f = await fixtureWithTools();
  assert.deepEqual(
    (await f.call('listSessions', 'Reset', 20)).sessions.map(({ id }) => id),
    ['s1'],
  );
  assert.ok((await f.call('readSession', 's1', 5)).error);
  assert.equal((await f.call('openSession', 's1')).session_id, 's1');
  f.app.setMessages('s1', [
    { id: 'q', role: 'user', text: 'Task', attachments: [{ uri: 'private-file' }] },
    { id: 't', type: 'tool', data: { rawOutput: 'private-tool-output' } },
    { id: 'a', role: 'agent', text: 'Result', streaming: true },
  ]);
  const info = await f.call('readSession', 's1', 5);
  assert.deepEqual(info.messages, [
    { id: 'q', role: 'user', text: 'Task', streaming: false },
    { id: 'a', role: 'agent', text: 'Result', streaming: true },
  ]);
  assert.ok((await f.call('readSession', 'other', 5)).error);
  assert.ok((await f.call('readSession', 's1', 51)).error);
  assert.equal((await f.call('createSession', 's1')).session_id, f.getPage().sessionId);
  assert.match(f.getPage().sessionId, /^pending-/);
});

test('send uses the named active session, waits for human input without approving it and cancels only the wait', async () => {
  const f = await fixtureWithTools();
  f.open('s1');
  f.getPage().agentInputAvailable = false;
  assert.ok((await f.call('sendPrompt', 's1', 'Blocked by draft', false)).error);
  f.getPage().agentInputAvailable = true;
  assert.ok((await f.call('sendPrompt', 'wrong', 'Wrong session', false)).error);
  assert.deepEqual(await f.call('sendPrompt', 's1', 'Authorized task', false), {
    accepted: true,
    session_id: 's1',
    steer: false,
  });
  await tick();
  assert.equal(f.app.getMessages('s1').at(-1).text, 'Authorized task');
  assert.ok((await f.call('sendPrompt', 's1', 'Duplicate task', false)).error);
  assert.equal((await f.call('waitForSession', 's1', 0)).timedOut, true);
  const caller = new AbortController();
  const cancelled = f.tools.waitForSession('s1', 10, caller.signal);
  caller.abort();
  assert.ok((await cancelled).error);
  assert.equal(f.app.isTurnRunning('s1'), true);

  f.app.updateRuntime('s1', { permission: { requestId: 'p1' } });
  const waiting = await f.call('waitForSession', 's1', 10);
  assert.equal(waiting.needsInput, true);
  assert.equal(waiting.timedOut, false);
  assert.equal(
    f.requests.some(({ payload }) => payload.method === 'agent_user_input_respond'),
    false,
  );

  f.app.agentdeckStore({ settings: { ...f.app.agentdeckStore.settings, relayId: 'different' } });
  assert.ok((await f.call('listSessions', '', 20)).error);
});

test('handlers refuse tools on Playground, disconnected or unmounted scopes', async () => {
  const f = documentFixture();
  const signal = new AbortController().signal;
  assert.ok((await new f.app.AgentDeckWebMcpToolsElement().listSessions('', 20, signal)).error);
  f.app.agentdeckStore({
    connection: 'connected',
    settings: { ...f.app.agentdeckStore.settings, relayId: f.app.PLAYGROUND_RELAY_ID },
  });
  assert.ok((await new f.app.AgentDeckWebMcpToolsElement().listSessions('', 20, signal)).error);
  const connected = await fixtureWithTools();
  connected.tools.isConnected = false;
  assert.ok((await connected.call('listSessions', '', 20)).error);
});
