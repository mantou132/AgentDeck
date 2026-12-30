import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentFixture, tick } from './helpers/app-fixture.mjs';

const modes = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'plan', name: 'Plan' },
  ],
};
const configOptions = [
  {
    id: 'permission',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [
      {
        group: 'modes',
        name: 'Modes',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ],
  },
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'model-a',
    options: [{ value: 'model-a', name: 'Model A' }],
  },
];

async function opened(options = { modes }) {
  const fixture = documentFixture();
  fixture.heldMethods.add('agent_session_open');
  await fixture.connect();
  const loading = fixture.app.ensureSessionLoaded('s1');
  await fixture.settleHost();
  fixture.reply(fixture.requests.at(-1), {
    sessionId: 's1',
    agent: 'codex',
    epoch: 'ep-1',
    seq: 0,
    running: false,
    userInputs: [],
    fullReplay: true,
    freshLoad: true,
    ...options,
  });
  await loading;
  return fixture;
}
const selects = (f, id = 's1') => f.app.getConfigSelects(f.app.getRuntime(id).options);
const selection = (f, id = 's1') => selects(f, id)[0];
const ids = (f, options) =>
  f.app
    .getConfigSelects(options)
    .map((select) => select.id)
    .join(',');
const changeMode = (f, session, value) => f.app.changeSessionConfig(session, selection(f, session.sessionId).id, value);
const request = (f, method) => f.requests.findLast((r) => r.payload.method === method);
const failed = (f, req) => f.deliver({ id: req.payload.id, error: 'mode rejected', peerId: 1 });
const finishPromptRpc = (f, req, answer, { sessionId = 's1', epoch } = {}) => {
  f.reply(req, { ok: true, agent: 'codex', sessionId });
  f.emitTurnAnswer(sessionId, answer, { epoch });
};

async function creating(f) {
  const pendingSession = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  assert.equal(selection(f, pendingSession.sessionId).currentValue, '');
  assert.equal(await changeMode(f, pendingSession, 'plan'), true);
  assert.equal(request(f, 'agent_session_create'), undefined);
  f.heldMethods.add('agent_session_create');
  const promotion = f.app.promotePendingSession(pendingSession, 'First task', [
    { id: 'notes', name: 'notes.txt', kind: 'text', text: 'keep me' },
  ]);
  await f.settleHost();
  return { pendingSession, promotion, creation: request(f, 'agent_session_create') };
}

test('mode selection uses reported capabilities; current-mode and config events stay in sync', async () => {
  const f = await opened({ modes, configOptions });
  assert.equal(ids(f, f.app.getRuntime('s1').options), 'permission,model');
  assert.equal(ids(f, { modes, configOptions: [configOptions[1]] }), 'mode,model');
  f.emitEvent('s1', {
    event: 'session_update',
    update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
  });
  await tick();
  assert.equal(selection(f).currentValue, 'plan');
  assert.equal(f.app.getRuntime('s1').options.configOptions[0].currentValue, 'plan');
  assert.equal(f.app.getRuntime('s1').options.configOptions[1].currentValue, 'model-a');
  assert.equal(ids(f, { configOptions: [configOptions[1]] }), 'model');
  assert.equal(ids(f, { modes: null, configOptions: null }), '');
});

test('mode change shows at once; rejection and timeout roll back', async () => {
  const f = await opened();
  const session = f.app.getSession('s1');
  let change = changeMode(f, session, 'plan');
  await tick();
  assert.equal(selection(f).currentValue, 'plan');
  assert.equal(await changeMode(f, session, 'plan'), true);
  assert.equal(f.requests.filter((r) => r.payload.method === 'agent_session_set_mode').length, 1);
  assert.deepEqual(request(f, 'agent_session_set_mode').payload.params, {
    agent: 'codex',
    sessionId: 's1',
    modeId: 'plan',
  });
  failed(f, request(f, 'agent_session_set_mode'));
  assert.equal(await change, false);
  assert.equal(selection(f).currentValue, 'default');
  change = changeMode(f, session, 'plan');
  await tick();
  await f.advance(15_000);
  assert.equal(await change, false);
  change = changeMode(f, session, 'plan');
  await tick();
  f.reply(request(f, 'agent_session_set_mode'), {});
  assert.equal(await change, true);
  assert.equal(selection(f).currentValue, 'plan');
  assert.equal(f.app.sendPrompt('s1', 'now ready'), true);
  await tick();
  finishPromptRpc(f, request(f, 'agent_prompt'), 'done');
  await tick();
});

test('a failed earlier change keeps the later choice', async () => {
  const f = await opened({ configOptions });
  const session = f.app.getSession('s1');
  const first = changeMode(f, session, 'plan');
  const second = changeMode(f, session, 'default');
  await tick();
  assert.equal(selection(f).currentValue, 'default');
  const sets = f.requests.filter((r) => r.payload.method === 'agent_session_set_config_option');
  assert.equal(sets.length, 2);
  failed(f, sets[0]);
  assert.equal(await first, false);
  assert.equal(selection(f).currentValue, 'default');
  f.reply(sets[1], { configOptions });
  assert.equal(await second, true);
});

for (const options of [{ modes }, { configOptions }]) {
  for (const finishesFirst of ['mode', 'prompt']) {
    test(`mode changes during a prompt using ${options.modes ? 'modes' : 'config'}; ${finishesFirst} finishes first`, async () => {
      const fixture = await opened(options);
      const session = fixture.app.getSession('s1');
      assert.equal(fixture.app.sendPrompt('s1', 'First task'), true);
      await tick();
      const prompt = request(fixture, 'agent_prompt');
      fixture.reply(prompt, { ok: true, agent: 'codex', sessionId: 's1' });
      const change = changeMode(fixture, session, 'plan');
      await tick();
      const method = options.modes ? 'agent_session_set_mode' : 'agent_session_set_config_option';
      const modeRequest = request(fixture, method);
      assert.ok(modeRequest);
      assert.equal(selection(fixture).currentValue, 'plan');
      assert.equal(fixture.app.sendPrompt('s1', 'Too early'), false);

      const finishMode = async () => {
        fixture.reply(
          modeRequest,
          options.modes
            ? {}
            : {
                configOptions: [{ ...configOptions[0], currentValue: 'plan' }, configOptions[1]],
              },
        );
        assert.equal(await change, true);
        assert.equal(selection(fixture).currentValue, 'plan');
      };
      const finishPrompt = async () => {
        fixture.emitTurnAnswer('s1', 'Done');
        await tick();
        assert.equal(fixture.app.runningSessionIds().length, 0);
      };
      if (finishesFirst === 'mode') await finishMode();
      else await finishPrompt();
      if (finishesFirst === 'mode') await finishPrompt();
      else await finishMode();

      const attachments = [{ id: 'notes', name: 'notes.txt', kind: 'text', text: 'Next task notes' }];
      assert.equal(fixture.app.sendPrompt('s1', 'Next task', attachments), true);
      await tick();
      const nextPrompt = request(fixture, 'agent_prompt');
      assert.equal(nextPrompt.payload.params.prompt, 'Next task');
      assert.deepEqual(nextPrompt.payload.params.attachments, [
        { type: 'text', text: '<attachment name="notes.txt">\nNext task notes\n</attachment>' },
      ]);
      finishPromptRpc(fixture, nextPrompt, 'Next answer');
      await tick();
    });
  }
}

test('rejected mode changes during a prompt leave the running task intact and permit retry', async () => {
  const fixture = await opened();
  const session = fixture.app.getSession('s1');
  assert.equal(fixture.app.sendPrompt('s1', 'Running task'), true);
  await tick();
  const prompt = request(fixture, 'agent_prompt');
  fixture.reply(prompt, { ok: true, agent: 'codex', sessionId: 's1' });
  let change = changeMode(fixture, session, 'plan');
  await tick();
  failed(fixture, request(fixture, 'agent_session_set_mode'));
  assert.equal(await change, false);
  assert.equal(selection(fixture).currentValue, 'default');
  assert.equal(fixture.app.isTurnRunning('s1'), true);
  assert.equal(fixture.app.getMessages('s1')[0].failed, undefined);
  change = changeMode(fixture, session, 'plan');
  await tick();
  fixture.reply(request(fixture, 'agent_session_set_mode'), {});
  assert.equal(await change, true);
  fixture.emitTurnAnswer('s1', 'Done');
  await tick();
  assert.equal(fixture.app.getMessages('s1').at(-1).text, 'Done');
});

test('config-only mode uses its reported ID and the server response; unrelated options are preserved', async () => {
  const f = await opened({ configOptions });
  assert.equal(selection(f).choices.length, 2);
  const change = changeMode(f, f.app.getSession('s1'), 'plan');
  await tick();
  assert.deepEqual(request(f, 'agent_session_set_config_option').payload.params, {
    agent: 'codex',
    sessionId: 's1',
    configId: 'permission',
    value: 'plan',
  });
  f.reply(request(f, 'agent_session_set_config_option'), {
    configOptions: [{ ...configOptions[0], currentValue: 'plan' }, configOptions[1]],
  });
  assert.equal(await change, true);
  assert.equal(selection(f).currentValue, 'plan');
  assert.equal(f.app.getRuntime('s1').options.configOptions[1].currentValue, 'model-a');
  f.emitEvent('s1', {
    event: 'session_update',
    update: { sessionUpdate: 'config_option_update', configOptions },
  });
  await tick();
  assert.equal(selection(f).currentValue, 'default');
});

test('pending session mode is applied after create and before the first prompt', async () => {
  const f = await opened();
  const { pendingSession, promotion, creation } = await creating(f);
  assert.deepEqual(creation.payload.params.configValues, { mode: 'plan' });
  assert.equal(await changeMode(f, pendingSession, 'default'), false);
  assert.equal(request(f, 'agent_prompt'), undefined);
  f.reply(creation, { sessionId: 'created', epoch: 'ep-created', seq: 0, modes: { ...modes, currentModeId: 'plan' } });
  assert.equal(request(f, 'agent_session_set_mode'), undefined);
  const live = await promotion;
  await tick();
  assert.equal(selection(f, live.sessionId).currentValue, 'plan');
  assert.equal(request(f, 'agent_prompt').payload.params.prompt, 'First task');
  finishPromptRpc(f, request(f, 'agent_prompt'), 'planned', { sessionId: 'created', epoch: 'ep-created' });
  await tick();
});

test('pending session mode rejected keeps the created session and input recoverable without sending', async () => {
  const f = await opened();
  const { pendingSession, promotion, creation } = await creating(f);
  f.reply(creation, { sessionId: 'created', epoch: 'ep-created', seq: 0, modes, configError: 'mode rejected' });
  const live = await promotion;
  f.app.discardPendingSession(pendingSession.sessionId);
  assert.equal(live.sessionId, 'created');
  assert.equal(request(f, 'agent_prompt'), undefined);
  assert.equal(f.app.runningSessionIds().length, 0);
  const message = f.app.getMessages('created')[0];
  assert.equal(message.failed, true);
  assert.equal(message.text, 'First task');
  assert.equal(message.attachments[0].text, 'keep me');
  assert.ok(f.app.getRuntime('created').error);
  assert.equal(f.app.sendPrompt('created', message.text, message.attachments), true);
  await tick();
  finishPromptRpc(f, request(f, 'agent_prompt'), 'retry', { sessionId: 'created', epoch: 'ep-created' });
  await tick();
  assert.equal(f.requests.filter((r) => r.payload.method === 'agent_session_create').length, 1);
});

test('pending selections the created session no longer supports are skipped', async () => {
  const f = await opened({ modes, configOptions });
  const pendingSession = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  await changeMode(f, pendingSession, 'plan');
  f.heldMethods.add('agent_session_create');
  const promotion = f.app.promotePendingSession(pendingSession, 'First task');
  await f.settleHost();
  f.reply(request(f, 'agent_session_create'), {
    sessionId: 'created',
    epoch: 'ep-created',
    seq: 0,
    configOptions: [{ ...configOptions[1], options: [{ value: 'model-b', name: 'Model B' }] }],
  });
  await promotion;
  await tick();
  assert.equal(request(f, 'agent_session_set_config_option'), undefined);
  assert.equal(request(f, 'agent_prompt').payload.params.sessionId, 'created');
  finishPromptRpc(f, request(f, 'agent_prompt'), 'done', { sessionId: 'created', epoch: 'ep-created' });
  await tick();
});

test('pending settings persist per agent and are applied to new sessions after restart', async () => {
  const model = { ...configOptions[1], options: [...configOptions[1].options, { value: 'model-b', name: 'Model B' }] };
  const f = await opened({ configOptions: [configOptions[0], model] });
  const draft = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  assert.equal(await f.app.changeSessionConfig(draft, 'model', 'model-b'), true);
  assert.equal(selects(f)[1].currentValue, 'model-a');

  const restarted = documentFixture(f);
  await restarted.connect();
  const pendingSession = restarted.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  assert.equal(ids(restarted, restarted.app.getRuntime(pendingSession.sessionId).options), 'permission,model');
  assert.equal(selects(restarted, pendingSession.sessionId)[1].currentValue, 'model-b');
  assert.equal(await changeMode(restarted, pendingSession, 'plan'), true);
  restarted.heldMethods.add('agent_session_create');
  const promotion = restarted.app.promotePendingSession(pendingSession, 'First task');
  await restarted.settleHost();
  const creation = request(restarted, 'agent_session_create');
  assert.deepEqual(creation.payload.params.configValues, { permission: 'plan', model: 'model-b' });
  restarted.reply(creation, {
    sessionId: 'created',
    epoch: 'ep-created',
    seq: 0,
    configOptions: [
      { ...configOptions[0], currentValue: 'plan' },
      { ...model, currentValue: 'model-b' },
    ],
  });
  await promotion;
  await tick();
  assert.equal(request(restarted, 'agent_session_set_config_option'), undefined);
  assert.equal(request(restarted, 'agent_prompt').payload.params.sessionId, 'created');
  assert.equal(selects(restarted, 'created')[1].currentValue, 'model-b');
  finishPromptRpc(restarted, request(restarted, 'agent_prompt'), 'done', { sessionId: 'created', epoch: 'ep-created' });
  await tick();
});

test('a fresh load trusts the daemon over stale local choices and leaves new sessions unchanged', async () => {
  const model = { ...configOptions[1], options: [...configOptions[1].options, { value: 'model-b', name: 'Model B' }] };
  const f = await opened({ configOptions: [configOptions[0], model] });
  const initial = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  const choices = selects(f, initial.sessionId);
  assert.equal(f.app.getConfigLabel(choices), 'Model');
  assert.equal(
    choices.every((item) => !item.currentValue),
    true,
  );
  await changeMode(f, initial, 'default');
  await f.app.changeSessionConfig(initial, 'model', 'model-a');
  const session = f.app.getSession('s1');
  for (const [configId, value, current] of [
    ['permission', 'plan', [{ ...configOptions[0], currentValue: 'plan' }, model]],
    [
      'model',
      'model-b',
      [
        { ...configOptions[0], currentValue: 'plan' },
        { ...model, currentValue: 'model-b' },
      ],
    ],
  ]) {
    const change = f.app.changeSessionConfig(session, configId, value);
    await tick();
    f.reply(request(f, 'agent_session_set_config_option'), { configOptions: current });
    assert.equal(await change, true);
  }

  const restarted = documentFixture(f);
  restarted.heldMethods.add('agent_session_open');
  await restarted.connect();
  const draft = restarted.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  assert.equal(
    selects(restarted, draft.sessionId)
      .map((item) => item.currentValue)
      .join(','),
    'default,model-a',
  );
  const loading = restarted.app.ensureSessionLoaded('s1');
  await restarted.settleHost();
  restarted.reply(request(restarted, 'agent_session_open'), {
    sessionId: 's1',
    agent: 'codex',
    epoch: 'ep-2',
    seq: 0,
    running: false,
    userInputs: [],
    fullReplay: true,
    freshLoad: true,
    configOptions: [configOptions[0], model],
  });
  await loading;
  assert.equal(request(restarted, 'agent_session_set_config_option'), undefined);
  assert.equal(restarted.app.isSessionOpened('s1'), true);
  assert.equal(
    selects(restarted)
      .map((item) => item.currentValue)
      .join(','),
    'default,model-a',
  );
});

test('the first create learns choices without pinning agent defaults, and a draft saves just the changed field', async () => {
  const f = documentFixture();
  await f.connect();
  f.heldMethods.add('agent_session_create');
  const draft = () => f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  const first = f.app.promotePendingSession(draft(), 'hello');
  await f.settleHost();
  assert.deepEqual(request(f, 'agent_session_create').payload.params.configValues, {});
  f.reply(request(f, 'agent_session_create'), { sessionId: 'created', epoch: 'ep-created', seq: 0, configOptions });
  await first;
  const second = draft();
  assert.equal(selects(f, second.sessionId).length, 2);
  assert.equal(
    selects(f, second.sessionId).every((item) => !item.currentValue),
    true,
  );
  await changeMode(f, second, 'plan');
  assert.deepEqual({ ...f.app.readConfigDefaults().codex.values }, { permission: 'plan' });
  const promotion = f.app.promotePendingSession(second, 'next');
  await f.settleHost();
  assert.deepEqual(request(f, 'agent_session_create').payload.params.configValues, { permission: 'plan' });
  const newModel = {
    ...configOptions[1],
    currentValue: 'model-b',
    options: [...configOptions[1].options, { value: 'model-b', name: 'Model B' }],
  };
  f.reply(request(f, 'agent_session_create'), {
    sessionId: 'next',
    epoch: 'ep-next',
    seq: 0,
    configOptions: [{ ...configOptions[0], currentValue: 'plan' }, newModel],
  });
  await promotion;
  assert.equal(request(f, 'agent_session_set_config_option'), undefined);
  assert.equal(selects(f, 'next')[1].currentValue, 'model-b');
  assert.deepEqual({ ...f.app.readConfigDefaults().codex.values }, { permission: 'plan' });
});

test('legacy saved choices survive a capability refresh', async () => {
  const f = documentFixture();
  f.localStorage.setItem(
    f.app.CONFIG_DEFAULTS_KEY,
    JSON.stringify({ codex: { modes: { ...modes, currentModeId: 'plan' } } }),
  );
  f.app.cacheConfigOptions('codex', { modes }, 'create');
  const draft = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  assert.equal(selection(f, draft.sessionId).currentValue, 'plan');
});

test('creating an older draft cannot overwrite a newer default', async () => {
  const f = await opened();
  const { promotion, creation } = await creating(f);
  const newer = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  await changeMode(f, newer, 'default');
  f.reply(creation, { sessionId: 'created', epoch: 'ep-created', seq: 0, modes: { ...modes, currentModeId: 'plan' } });
  const live = await promotion;
  assert.equal(selection(f, live.sessionId).currentValue, 'plan');
  const next = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  assert.equal(selection(f, next.sessionId).currentValue, 'default');
});

test('first pending session uses agent default and captures capabilities; cancel during mode setup sends no prompt', async () => {
  const f = documentFixture();
  await f.connect();
  const pendingSession = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  assert.equal(selects(f, pendingSession.sessionId).length, 0);
  f.heldMethods.add('agent_session_create');
  let promotion = f.app.promotePendingSession(pendingSession, 'default');
  await tick();
  f.reply(request(f, 'agent_session_create'), { sessionId: 'created', epoch: 'ep-created', seq: 0, modes });
  await promotion;
  await tick();
  assert.equal(selection(f, 'created').currentValue, 'default');
  assert.equal(request(f, 'agent_session_set_mode'), undefined);
  finishPromptRpc(f, request(f, 'agent_prompt'), 'done', { sessionId: 'created', epoch: 'ep-created' });
  await tick();
  const next = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  await changeMode(f, next, 'plan');
  promotion = f.app.promotePendingSession(next, 'cancel');
  await tick();
  f.app.cancelTurn(next.sessionId);
  f.reply(request(f, 'agent_session_create'), { sessionId: 'next', epoch: 'ep-next', seq: 0, modes });
  assert.equal(await promotion, null);
  await tick();
  assert.equal(request(f, 'agent_session_close').payload.params.sessionId, 'next');
  assert.equal(f.requests.filter((r) => r.payload.method === 'agent_prompt').length, 1);
});

test('opening a session with fewer models cannot narrow the next draft or its create request', async () => {
  const model = {
    ...configOptions[1],
    options: [...configOptions[1].options, { value: 'model-b', name: 'Model B' }],
  };
  const f = await opened({ configOptions: [model] });
  const draft = () => f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  await f.app.changeSessionConfig(draft(), 'model', 'model-b');
  const loading = f.app.ensureSessionLoaded('s1', { force: true });
  await f.settleHost();
  f.reply(request(f, 'agent_session_open'), {
    sessionId: 's1',
    agent: 'codex',
    epoch: 'ep-2',
    seq: 0,
    fullReplay: true,
    configOptions: [configOptions[1]],
  });
  await loading;
  assert.equal(selection(f).choices.length, 1);
  const next = draft();
  assert.equal(selection(f, next.sessionId).currentValue, 'model-b');
  f.heldMethods.add('agent_session_create');
  const promotion = f.app.promotePendingSession(next, 'hello');
  await f.settleHost();
  const creation = request(f, 'agent_session_create');
  assert.deepEqual(creation.payload.params.configValues, { model: 'model-b' });
  f.reply(creation, { sessionId: 'created', epoch: 'ep-created', seq: 0, configOptions: [configOptions[1]] });
  await promotion;
  assert.equal(request(f, 'agent_session_set_config_option'), undefined);
  assert.equal(selection(f, 'created').currentValue, 'model-a');
});

test('a config update buffered during open takes precedence over the older snapshot', async () => {
  const f = documentFixture();
  f.heldMethods.add('agent_session_open');
  await f.connect();
  const loading = f.app.ensureSessionLoaded('s1');
  await f.settleHost();
  f.app.handleSessionEvent('s1', 'ep-1', {
    seq: 1,
    event: 'session_update',
    update: { sessionUpdate: 'config_option_update', configOptions: [{ ...configOptions[0], currentValue: 'plan' }] },
  });
  f.reply(request(f, 'agent_session_open'), {
    sessionId: 's1',
    agent: 'codex',
    epoch: 'ep-1',
    seq: 0,
    fullReplay: true,
    configOptions,
  });
  await loading;
  assert.equal(f.app.getRuntime('s1').lastSeq, 1);
  assert.equal(selection(f).currentValue, 'plan');
});

test('a first draft previews its workspace and trusts the setup response even when a selection is ignored', async () => {
  const f = documentFixture();
  await f.connect();
  f.heldMethods.add('agent_session_options');
  f.heldMethods.add('agent_session_create');
  const draft = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  await f.settleHost();
  const preview = request(f, 'agent_session_options');
  assert.equal(preview.payload.params.cwd, '/tmp');
  assert.equal(request(f, 'agent_session_create'), undefined);
  f.reply(preview, { configOptions });
  await tick();
  assert.equal(selection(f, draft.sessionId).currentValue, '');
  await changeMode(f, draft, 'plan');
  const sending = f.app.promotePendingSession(draft, 'hello');
  await f.settleHost();
  const creation = request(f, 'agent_session_create');
  assert.deepEqual(creation.payload.params.configValues, { permission: 'plan' });
  f.reply(creation, { sessionId: 'created', epoch: 'ep-created', seq: 0, configOptions });
  await sending;
  assert.equal(request(f, 'agent_session_set_config_option'), undefined);
  assert.equal(selection(f, 'created').currentValue, 'default');
});

test('late previews cannot overwrite edited or discarded drafts or delay the first send', async () => {
  const f = await opened({ modes });
  f.heldMethods.add('agent_session_options');
  const draft = () => f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  const first = draft();
  await f.settleHost();
  await changeMode(f, first, 'plan');
  f.reply(request(f, 'agent_session_options'), { configOptions });
  await tick();
  assert.equal(selection(f, first.sessionId).currentValue, 'plan');
  const second = draft();
  await f.settleHost();
  f.app.discardPendingSession(second.sessionId);
  f.reply(request(f, 'agent_session_options'), { configOptions });
  await tick();
  assert.equal(f.app.getRuntime(second.sessionId).options, undefined);
  const third = draft();
  f.heldMethods.add('agent_session_create');
  const sending = f.app.promotePendingSession(third, 'hello');
  await f.settleHost();
  const creation = request(f, 'agent_session_create');
  assert.deepEqual(creation.payload.params.configValues, { mode: 'plan' });
  f.reply(request(f, 'agent_session_options'), { configOptions });
  await tick();
  assert.equal(selection(f, third.sessionId).currentValue, 'plan');
  f.reply(creation, { sessionId: 'created', epoch: 'ep-created', seq: 0, modes: { ...modes, currentModeId: 'plan' } });
  await sending;
});

test('an outdated host warns only once across reconnects and still accepts the first prompt', async () => {
  const f = documentFixture(undefined, { hostVersion: '1.3.6' });
  const connections = [];
  f.app.addTransportMessageHandler((message) => {
    if (message.connection === 'connected') connections.push(message);
  });
  await f.connect();
  const warning = connections.at(-1).upgradeWarning;
  assert.match(warning, /upgrade/i);
  assert.equal(f.app.isDaemonOutdated(undefined), true);
  assert.equal(f.app.isDaemonOutdated('1.3.7-beta.1'), false);
  assert.equal(f.app.isDaemonOutdated('1.4.0'), false);
  f.app.cacheConfigOptions('codex', { modes }, 'create');
  const pending = f.app.createPendingSession({ agent: 'codex', cwd: '/tmp' });
  await changeMode(f, pending, 'plan');
  const sending = f.app.promotePendingSession(pending, 'hello');
  await f.settleHost();
  assert.equal((await sending).sessionId, 'created');
  assert.deepEqual(request(f, 'agent_session_create').payload.params.configValues, { mode: 'plan' });
  assert.equal(request(f, 'agent_prompt').payload.params.prompt, 'hello');
  finishPromptRpc(f, request(f, 'agent_prompt'), 'done', { sessionId: 'created', epoch: 'ep-created' });
  await tick();
  f.transport.reconnectTransport(true);
  await tick();
  f.sockets.at(-1).open();
  await f.settleHost();
  assert.ok(connections.length >= 2);
  assert.equal(connections.filter((item) => item.upgradeWarning).length, 1);
});
