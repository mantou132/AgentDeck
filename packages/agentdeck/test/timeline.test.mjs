import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentFixture } from './helpers/app-fixture.mjs';

const {
  generatedImageMarkdown,
  getProcessSummary,
  getToolCommand,
  getToolStatus,
  groupTimelineMessages,
  reduceSessionEvent,
  extractMessageAttachments,
  parseToolOutputs,
} = documentFixture().app;

const plain = (value) => JSON.parse(JSON.stringify(value));

test('tool summaries show shell commands and fall back to the reported tool title', () => {
  const tool = { toolCallId: 'tool', title: 'Execute command' };
  assert.equal(getToolCommand({ ...tool, rawInput: { command: 'pnpm run check' } }), 'pnpm run check');
  assert.equal(getToolCommand({ ...tool, rawInput: { cmd: 'rg permission src' } }), 'rg permission src');
  assert.equal(getToolCommand({ ...tool, rawInput: 'git status --short' }), 'git status --short');
  assert.equal(
    getToolCommand({ ...tool, title: 'Read src/pages/session.ts', rawInput: { path: 'src/pages/session.ts' } }),
    'Read src/pages/session.ts',
  );
});

test('live summaries select an unfinished tool even after another tool or thought arrives', () => {
  let messages = [{ id: 'user', role: 'user', text: 'Review this project' }];
  const apply = (update) => {
    messages = reduceSessionEvent(
      messages,
      { event: 'session_update', update },
      { agent: 'codex', streaming: true },
    ).messages;
  };
  apply({
    sessionUpdate: 'tool_call',
    toolCallId: 'check',
    title: 'Execute command',
    status: 'in_progress',
    rawInput: { command: 'pnpm run check' },
  });
  apply({
    sessionUpdate: 'tool_call',
    toolCallId: 'status',
    title: 'Execute command',
    status: 'completed',
    rawInput: { cmd: 'git status --short' },
  });
  apply({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Waiting for the check' } });
  const group = () => groupTimelineMessages(messages, true).find((item) => item.type === 'group').group;
  assert.equal(getProcessSummary(group()), 'pnpm run check');
  const diffContent = [{ type: 'diff', path: 'src/app.ts', oldText: 'old', newText: 'new' }];
  apply({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'check',
    rawInput: { command: 'pnpm run check --verbose' },
    content: diffContent,
    rawOutput: { exitCode: 0, stdout: 'All checks passed' },
  });
  assert.equal(getProcessSummary(group()), 'pnpm run check --verbose');
  const checkTool = messages.findLast((message) => message.type === 'tool' && message.data.toolCallId === 'check');
  assert.deepEqual(plain(checkTool.data.content), diffContent);
  assert.deepEqual(plain(checkTool.data.rawOutput), { exitCode: 0, stdout: 'All checks passed' });
  apply({ sessionUpdate: 'tool_call_update', toolCallId: 'check', status: 'completed' });
  assert.equal(getProcessSummary(group()), 'Thinking…');
});

test('parseToolOutputs extracts text, structured rawOutput, and ignores duplicates', () => {
  const toolData = {
    toolCallId: 't1',
    title: 'Run task',
    content: [
      { type: 'text', text: 'First line of stdout' },
      { type: 'content', content: { type: 'text', text: 'Second line of stdout' } },
    ],
    rawOutput: 'First line of stdout',
  };
  const parsed = parseToolOutputs(toolData);
  assert.deepEqual(plain(parsed.texts), ['First line of stdout', 'Second line of stdout']);
  assert.equal(parsed.raw, undefined);

  const structured = parseToolOutputs({
    toolCallId: 't2',
    title: 'Check files',
    rawOutput: { files: ['a.ts', 'b.ts'], count: 2 },
  });
  assert.deepEqual(plain(structured.texts), []);
  assert.deepEqual(plain(structured.raw), { files: ['a.ts', 'b.ts'], count: 2 });

  const fencedData = {
    toolCallId: 't3',
    title: 'Run bash',
    content: [{ type: 'text', text: '```console\n(Bash completed with no output)\n```' }],
    rawOutput: '(Bash completed with no output)',
  };
  const fencedParsed = parseToolOutputs(fencedData);
  assert.deepEqual(plain(fencedParsed.texts), ['```console\n(Bash completed with no output)\n```']);
  assert.equal(fencedParsed.raw, undefined);
});

test('generated image previews survive both tool updates and history replay', () => {
  const tool = { toolCallId: 'image', title: 'Image generation' };
  const uri = '/tmp/art (1).png';
  const result = {
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'Revised prompt: art' } },
      { type: 'content', content: { type: 'image', uri, mimeType: 'image/png' } },
    ],
    rawOutput: { savedPath: uri, result: 'AAAA' },
  };
  for (const updates of [
    [{ sessionUpdate: 'tool_call', ...tool, ...result }],
    [
      { sessionUpdate: 'tool_call', ...tool },
      { sessionUpdate: 'tool_call_update', toolCallId: tool.toolCallId, ...result },
    ],
  ]) {
    let messages = [];
    for (const update of updates) {
      messages = reduceSessionEvent(
        messages,
        { event: 'session_update', update },
        { agent: 'codex-acp', streaming: updates.length > 1 },
      ).messages;
    }
    const [group] = groupTimelineMessages(messages, false);
    assert.equal(generatedImageMarkdown(group.group), '![](</tmp/art%20(1).png>)');
    const parsed = parseToolOutputs(messages[0].data);
    assert.deepEqual(plain(parsed.texts), ['Revised prompt: art', '![](</tmp/art%20(1).png>)']);
    assert.equal(parsed.raw, undefined);
  }
  assert.deepEqual(plain(parseToolOutputs({ ...tool, rawOutput: result.rawOutput }).texts), [
    '![](</tmp/art%20(1).png>)',
  ]);
  assert.deepEqual(
    plain(
      parseToolOutputs({
        ...tool,
        content: [{ type: 'content', content: { type: 'image', uri: 'https://example.org/a.png' } }],
      }).texts,
    ),
    [],
  );
});

test('collapsed groups show only completed generated images, once per file', () => {
  const tool = (title, status, uri) => ({
    type: 'tool',
    data: { title, status, content: [{ type: 'content', content: { type: 'image', uri } }] },
  });
  const items = [
    tool('View image', 'completed', '/input.png'),
    tool('Image generation', 'failed', '/failed.png'),
    tool('Image generation', 'completed', '/first.png'),
    tool('Image generation', 'completed', '/first.png'),
    tool('Image generation', 'completed', '/second.png'),
  ];
  assert.equal(generatedImageMarkdown({ items }), '![](</first.png>)\n\n![](</second.png>)');
});

test('finished history uses a general summary instead of an old command', () => {
  const thought = { id: 'thought', type: 'thought', text: 'Thinking', pending: false };
  const group = {
    id: 'group',
    pending: false,
    items: [
      { id: 'old', type: 'tool', data: { toolCallId: 'old', title: 'old command', status: 'in_progress' } },
      { id: 'last', type: 'tool', data: { toolCallId: 'last', title: 'last command', status: 'completed' } },
      thought,
    ],
  };
  assert.equal(getProcessSummary(group), '2 tool calls');
  assert.equal(getProcessSummary({ ...group, items: [thought] }), 'Thought process');
  assert.equal(getProcessSummary({ ...group, pending: true, items: [thought] }), 'Thinking…');
});

test('starting another task does not revive unfinished tools from an earlier turn', () => {
  const oldTool = { toolCallId: 'old', title: 'Old command', status: 'in_progress' };
  const newTool = { toolCallId: 'new', title: 'New command', status: 'in_progress' };
  const messages = [
    { id: 'first', role: 'user', text: 'First task' },
    { id: 'old', type: 'tool', data: oldTool },
    { id: 'second', role: 'user', text: 'Second task' },
    { id: 'new', type: 'tool', data: newTool },
  ];
  const groups = groupTimelineMessages(messages, true)
    .filter((item) => item.type === 'group')
    .map((item) => item.group);
  assert.equal(groups[0].pending, false);
  assert.equal(getToolStatus(oldTool, groups[0].pending), 'ended');
  assert.equal(getProcessSummary(groups[0]), '1 tool calls');
  assert.equal(groups[1].pending, true);
  assert.equal(getToolStatus(newTool, groups[1].pending), 'in_progress');
  assert.equal(getProcessSummary(groups[1]), 'New command');
  assert.ok(
    groupTimelineMessages(messages, false)
      .filter((item) => item.type === 'group')
      .every((item) => !item.group.pending),
  );
  assert.equal(getToolStatus({ ...oldTool, status: 'failed' }, false), 'failed');
});

test('empty agent text messages do not split process groups, but non-empty or attachment messages do', () => {
  const thought = { id: 'thought', type: 'thought', text: 'Thinking', pending: false };
  const tool1 = { id: 'tool-1', type: 'tool', data: { toolCallId: 'tool-1', title: 'Tool 1', status: 'completed' } };
  const tool2 = { id: 'tool-2', type: 'tool', data: { toolCallId: 'tool-2', title: 'Tool 2', status: 'completed' } };
  const emptyAgentMessage = { id: 'empty', role: 'agent', text: '\n\n' };
  const whitespaceAgentMessage = { id: 'ws', role: 'agent', text: '   ' };

  const mergedItems = groupTimelineMessages(
    [{ id: 'user', role: 'user', text: 'Question' }, thought, emptyAgentMessage, tool1, whitespaceAgentMessage, tool2],
    false,
  );

  assert.equal(mergedItems.length, 2);
  assert.equal(mergedItems[0].type, 'message');
  assert.equal(mergedItems[1].type, 'group');
  assert.equal(mergedItems[1].group.items.length, 3);
  assert.equal(getProcessSummary(mergedItems[1].group), '2 tool calls');

  const splitItems = groupTimelineMessages(
    [
      { id: 'user', role: 'user', text: 'Question' },
      thought,
      { id: 'real', role: 'agent', text: 'Here is what I found:' },
      tool1,
    ],
    false,
  );

  assert.equal(splitItems.length, 4);
  assert.equal(splitItems[1].type, 'group');
  assert.equal(splitItems[2].type, 'message');
  assert.equal(splitItems[3].type, 'group');

  const attachmentItems = groupTimelineMessages(
    [
      { id: 'user', role: 'user', text: 'Question' },
      thought,
      { id: 'attachment-msg', role: 'agent', text: '', attachments: [{ id: 'a1', kind: 'image', name: 'img' }] },
      tool1,
    ],
    false,
  );

  assert.equal(attachmentItems.length, 4);
  assert.equal(attachmentItems[1].type, 'group');
  assert.equal(attachmentItems[2].type, 'message');
  assert.equal(attachmentItems[3].type, 'group');
});

test('inline base64 images in message text become attachments instead of links', () => {
  const markdown = 'before\n![shot](data:image/png;base64,QUJD) after\n[titled](data:image/jpeg;base64,REVG)';
  const { attachments, markdown: rest } = extractMessageAttachments(markdown, 'Image');
  assert.equal(rest, 'before\n after\n');
  assert.equal(attachments.length, 2);
  assert.deepEqual(plain(attachments.map(({ name, mimeType, data }) => ({ name, mimeType, data }))), [
    { name: 'shot', mimeType: 'image/png', data: 'QUJD' },
    { name: 'titled', mimeType: 'image/jpeg', data: 'REVG' },
  ]);
  assert.deepEqual(plain(attachments.map(({ previewUrl }) => previewUrl)), [
    'data:image/png;base64,QUJD',
    'data:image/jpeg;base64,REVG',
  ]);
  assert.equal(extractMessageAttachments('no images here', 'Image').attachments.length, 0);
  assert.equal(extractMessageAttachments('no images here', 'Image').markdown, 'no images here');
  const cached = extractMessageAttachments(markdown, 'Image');
  assert.equal(cached.attachments, attachments);
  assert.equal(cached.attachments[0].id, attachments[0].id);
});

test('codex imported history turns external agent tool markers into grouped tool calls', () => {
  let messages = [{ id: 'user', role: 'user', text: 'Add an element' }];
  const apply = (text, agent = 'codex-acp') => {
    messages = reduceSessionEvent(
      messages,
      { event: 'session_update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
      { agent, streaming: false },
    ).messages;
  };
  apply('Look first:');
  apply(
    '[external_agent_tool_call: Bash]\ndescription: List files\ncommand: ls && cat package.json\n[/external_agent_tool_call]',
  );
  apply('[external_agent_tool_result]\nLICENSE\nREADME.md\n[/external_agent_tool_result]');
  apply('[external_agent_tool_call: Read]\nfile: /repo/a.ts\n[/external_agent_tool_call]');
  apply('[external_agent_tool_result: error]\nFile not found\n[/external_agent_tool_result]');
  apply('[external_agent_tool_call: Skill]\ninput: {"skill":"run"}\n[/external_agent_tool_call]Done.');

  const items = groupTimelineMessages(messages, false);
  assert.deepEqual(
    plain(items.map((item) => (item.type === 'message' ? item.message.text : item.group.items.length))),
    ['Add an element', 'Look first:', 3, 'Done.'],
  );
  const [bash, read, skill] = items[2].group.items.map((item) => plain(item.data));
  assert.equal(bash.status, 'completed');
  assert.equal(getToolCommand(bash), 'ls && cat package.json');
  assert.deepEqual(plain(parseToolOutputs(bash).texts), ['LICENSE\nREADME.md']);
  assert.equal(read.title, 'Read /repo/a.ts');
  assert.equal(read.status, 'failed');
  assert.deepEqual(skill.rawInput, { skill: 'run' });
  assert.equal(skill.status, undefined);

  messages = [];
  apply('[external_agent_tool_call: Bash]\ncommand: ls\n[/external_agent_tool_call]', 'claude-acp');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'agent');
});

test('the trailing process group stays pending while the task is still running', () => {
  const messages = [
    { id: 'user', role: 'user', text: 'Task' },
    { id: 'done', type: 'tool', data: { toolCallId: 'done', title: 'Done command', status: 'completed' } },
  ];
  const [, running] = groupTimelineMessages(messages, true);
  assert.equal(running.group.pending, true);
  assert.equal(getProcessSummary(running.group), 'Thinking…');
  assert.equal(groupTimelineMessages(messages, false)[1].group.pending, false);
});

test('agent messages keep the latest ACP message id as a fork point', () => {
  let messages = [{ id: 'user', role: 'user', text: 'Hi' }];
  const apply = (update) => {
    messages = reduceSessionEvent(
      messages,
      { event: 'session_update', update },
      { agent: 'claude-acp', streaming: false },
    ).messages;
  };
  apply({ sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: { type: 'text', text: 'One ' } });
  apply({ sessionUpdate: 'agent_message_chunk', messageId: 'a2', content: { type: 'text', text: 'two' } });
  apply({ sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: 'Next' } });
  assert.deepEqual(
    plain(messages).map(({ role, text, messageId }) => ({ role, text, messageId })),
    [
      { role: 'user', text: 'Hi', messageId: undefined },
      { role: 'agent', text: 'One two', messageId: 'a2' },
      { role: 'user', text: 'Next', messageId: undefined },
    ],
  );
});
