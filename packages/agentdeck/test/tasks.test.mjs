import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentFixture, tick } from './helpers/app-fixture.mjs';

const daily = (timeZone) => ({ type: 'daily', times: ['09:00'], weekdays: [], timeZone });

test('formatSchedule names the time zone only when it is not this device’s', async () => {
  const { app } = documentFixture();
  const here = app.deviceTimeZone();
  const there = here === 'Asia/Shanghai' ? 'America/New_York' : 'Asia/Shanghai';
  const zoneName = new Intl.DateTimeFormat(app.i18n?.currentLanguage, { timeZone: there, timeZoneName: 'shortGeneric' })
    .formatToParts()
    .find((part) => part.type === 'timeZoneName').value;

  const local = app.formatSchedule(daily(here));
  assert.match(local, / 09:00$/);
  assert.equal(app.formatSchedule(daily(there)), `${local} ${zoneName}`);
});

test('a card matches a saved task only when schedule and optional settings match', async () => {
  const { app } = documentFixture();
  const task = { name: 'Inbox', prompt: 'Sort', schedule: daily('Asia/Shanghai'), timeoutMinutes: 60, retries: 0 };
  app.tasksStore({ tasks: [task] });
  assert.equal(app.isDraftSaved({ name: 'Inbox', prompt: 'Sort', schedule: daily('Asia/Shanghai') }), true);
  assert.equal(app.isDraftSaved({ ...task, schedule: daily('America/New_York') }), false);
  assert.equal(app.isDraftSaved({ ...task, timeoutMinutes: 90 }), false);
  assert.equal(app.isDraftSaved({ ...task, retries: 2 }), false);
});

test('getSessionTask finds the task from origin, run, lastRun or taskRuns', () => {
  const { app } = documentFixture();
  const task = {
    id: 't1',
    name: 'Inbox',
    agent: 'codex',
    cwd: '/repo',
    prompt: 'Sort',
    schedule: daily('Asia/Shanghai'),
    configOptions: {},
    timeoutMinutes: 60,
    retries: 0,
    enabled: true,
    originSessionId: 'orig-1',
    running: false,
    lastRun: { sessionId: 'run-last' },
  };
  app.tasksStore({ tasks: [task], taskRuns: { t1: [{ sessionId: 'run-old' }] } });

  assert.equal(app.getSessionTask({ sessionId: 'run-any', task: { id: 't1', name: 'Inbox' } })?.id, 't1');
  assert.equal(app.getSessionTask({ sessionId: 'orig-1' })?.id, 't1');
  assert.equal(app.getSessionTask({ sessionId: 'run-last' })?.id, 't1');
  assert.equal(app.getSessionTask({ sessionId: 'run-old' })?.id, 't1');
  assert.equal(app.getSessionTask({ sessionId: 'unrelated' }), undefined);
});

test('saveTaskFromSession in a run session updates the task without replacing originSessionId', async () => {
  const fixture = documentFixture();
  await fixture.connect();
  const existing = {
    id: 't1',
    name: 'Inbox',
    agent: 'codex',
    cwd: '/repo',
    prompt: 'Sort',
    schedule: daily('Asia/Shanghai'),
    configOptions: {},
    timeoutMinutes: 60,
    retries: 1,
    enabled: false,
    originSessionId: 'orig-1',
    running: false,
  };
  fixture.app.tasksStore({ tasks: [existing] });

  const draft = { name: 'Inbox v2', prompt: 'Sort urgent', schedule: { type: 'interval', minutes: 30 } };
  const saving = fixture.app.saveTaskFromSession(
    { sessionId: 'run-1', agent: 'codex', cwd: '/repo', task: { id: 't1', name: 'Inbox' } },
    draft,
  );
  await tick();

  const upsertReq = fixture.requests.find((req) => req.payload?.method === 'task_upsert');
  assert.ok(upsertReq);
  const sent = upsertReq.payload.params.task;
  assert.equal(sent.id, 't1');
  assert.equal(sent.originSessionId, 'orig-1');
  assert.equal(sent.name, 'Inbox v2');
  assert.equal(sent.timeoutMinutes, 60);
  assert.equal(sent.retries, 1);
  assert.equal(sent.enabled, false);

  fixture.sockets.at(-1).frame({ type: 'stored', message_id: upsertReq.message_id });
  fixture.reply(upsertReq, { task: { ...existing, ...sent } });
  await fixture.settleHost();
  assert.equal(await saving, 'updated');
});
