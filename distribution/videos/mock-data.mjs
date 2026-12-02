/**
 * Bilingual demo datasets and scripted streaming scenarios for programmatic
 * AgentDeck App screen-recording generation (`distribution/videos/generate.mjs`).
 */

const sampleDiff = `diff --git a/src/auth/refresh.ts b/src/auth/refresh.ts
index 8a41c2f..e9d04b1 100644
--- a/src/auth/refresh.ts
+++ b/src/auth/refresh.ts
@@ -12,13 +12,24 @@ export class TokenManager {
   #token = '';
   #expiresAt = 0;
+  #inflight: Promise<string> | null = null;
 
   async getValidToken(): Promise<string> {
-    if (Date.now() < this.#expiresAt - 5e3) {
+    const skewMs = 15_000;
+    if (this.#token && !this.#isStale(skewMs)) {
       return this.#token;
     }
-    const res = await this.#fetchToken();
-    this.#token = res.token;
-    this.#expiresAt = res.expiresAt;
-    return this.#token;
+    if (!this.#inflight) {
+      this.#inflight = this.#refreshOnce()
+        .finally(() => {
+          this.#inflight = null;
+        });
+    }
+    return this.#inflight;
+  }
+
+  async #refreshOnce(): Promise<string> {
+    const res = await this.#fetchToken();
+    this.#token = res.token;
+    this.#expiresAt = res.expiresAt;
+    return res.token;
   }
 }
`;

export function createVideoMockData(lang) {
  const isZh = lang === 'zh-CN';
  const home = '/Users/alex';
  const cwd = `${home}/workspace/agentdeck`;
  const now = Date.now();
  const minsAgo = (m) => new Date(now - m * 60_000).toISOString();

  const hosts = [
    {
      relayId: '01234567-89ab-cdef-0123-456789abcdef',
      relayUrl: 'ws://127.0.0.1/mock-relay',
      hostname: 'MacBook-Pro.local',
      home,
      agent: 'claude-acp',
    },
    {
      relayId: '11234567-89ab-cdef-0123-456789abcde0',
      relayUrl: 'ws://127.0.0.1/mock-relay',
      hostname: 'Mac-mini-Home.local',
      home,
      agent: 'codex-acp',
    },
    {
      relayId: '21234567-89ab-cdef-0123-456789abcde1',
      relayUrl: 'ws://127.0.0.1/mock-relay',
      hostname: 'dev-box-tokyo',
      home: '/home/alex',
      agent: 'claude-acp',
    },
  ];

  const configOptions = [
    {
      id: 'model',
      name: isZh ? '模型' : 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'claude-sonnet-4-6',
      options: [
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      ],
    },
    {
      id: 'mode',
      name: isZh ? '模式' : 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: isZh ? '默认' : 'Default' },
        { value: 'plan', name: isZh ? '仅规划' : 'Plan' },
      ],
    },
  ];

  const sessions = [
    {
      sessionId: 'sess-dispatch',
      cwd,
      title: isZh ? '优化登录态并发刷新逻辑' : 'Deduplicate concurrent token refresh',
      updatedAt: minsAgo(2),
      unread: false,
    },
    {
      sessionId: 'sess-approve',
      cwd,
      title: isZh ? '合并修复并推送发布分支' : 'Run tests and push release branch',
      updatedAt: minsAgo(5),
      unread: true,
    },
    {
      sessionId: 'sess-diff',
      cwd,
      title: isZh ? '修复刷新令牌竞态条件' : 'Fix token refresh race condition',
      updatedAt: minsAgo(18),
      unread: false,
    },
  ];

  const pendingPermission = {
    agent: 'claude-acp',
    sessionId: 'sess-approve',
    requestId: 'perm-video-1',
    toolCall: {
      title: isZh ? '执行终端命令' : 'Run shell command',
      kind: 'execute',
      rawInput: {
        command: 'pnpm test && git push origin release/v1.1',
        cwd,
      },
    },
    options: [
      { optionId: 'allow_once', name: isZh ? '允许一次' : 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', name: isZh ? '始终允许' : 'Always allow', kind: 'allow_always' },
      { optionId: 'reject_once', name: isZh ? '拒绝' : 'Reject', kind: 'reject_once' },
    ],
  };

  const sessionEvents = {
    'sess-dispatch': {
      running: false,
      steeringSupported: true,
      userInputs: [],
      suggestion: null,
      events: [
        {
          seq: 1,
          event: 'session_update',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'text',
              text: isZh
                ? '帮我看一下 src/auth/refresh.ts，并发请求时会不会重复刷新 token？'
                : 'Check src/auth/refresh.ts — can concurrent requests trigger duplicate token refreshes?',
            },
          },
        },
        {
          seq: 2,
          event: 'session_update',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-d1',
            title: isZh ? '读取 src/auth/refresh.ts' : 'Read src/auth/refresh.ts',
            kind: 'read',
            status: 'completed',
          },
        },
        {
          seq: 3,
          event: 'session_update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: isZh
                ? '是的，`getValidToken()` 没有复用进行中的刷新 Promise，并发调用时会重复请求刷新接口。'
                : 'Yes — `getValidToken()` does not coalesce in-flight refreshes, so concurrent callers hit the token endpoint multiple times.',
            },
          },
        },
      ],
    },
    'sess-approve': {
      running: true,
      steeringSupported: true,
      userInputs: [{ method: 'agent_permission_request', params: pendingPermission }],
      suggestion: null,
      events: [
        {
          seq: 1,
          event: 'session_update',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'text',
              text: isZh
                ? '跑完单元测试后帮我推送到 release/v1.1 分支。'
                : 'Run the test suite and push to release/v1.1 once green.',
            },
          },
        },
        {
          seq: 2,
          event: 'session_update',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-a1',
            title: isZh ? '检查 Git 工作区状态' : 'Check git status',
            kind: 'execute',
            status: 'completed',
          },
        },
        {
          seq: 3,
          event: 'session_update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: isZh
                ? '工作区已清理完毕，准备执行测试并推送 `release/v1.1`，请确认：'
                : 'Working tree is clean. Ready to run tests and push `release/v1.1` — please approve:',
            },
          },
        },
        {
          seq: 4,
          event: 'session_update',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-a2',
            title: 'pnpm test && git push origin release/v1.1',
            kind: 'execute',
            status: 'in_progress',
          },
        },
      ],
    },
    'sess-diff': {
      running: false,
      steeringSupported: true,
      userInputs: [],
      suggestion: null,
      events: [
        {
          seq: 1,
          event: 'session_update',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'text',
              text: isZh
                ? '给 TokenManager 加上并发刷新去重，顺便把提前量改成 15 秒。'
                : 'Coalesce concurrent refreshes in TokenManager and bump the skew window to 15s.',
            },
          },
        },
        {
          seq: 2,
          event: 'session_update',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-diff-1',
            title: isZh ? '编辑 src/auth/refresh.ts' : 'Edit src/auth/refresh.ts',
            kind: 'edit',
            status: 'completed',
          },
        },
        {
          seq: 3,
          event: 'session_update',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-diff-2',
            title: 'pnpm test test/auth-refresh.test.mjs',
            kind: 'execute',
            status: 'completed',
          },
        },
        {
          seq: 4,
          event: 'session_update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: isZh
                ? '已完成修改并通过全部 14 项单元测试：\n\n- 新增 `#inflight` 复用同一刷新 Promise\n- 将提前刷新窗口调整为 `15_000 ms`\n\n点击顶部仓库路径即可查看完整 Git Diff。'
                : 'Done — all 14 unit tests pass:\n\n- Added `#inflight` promise coalescing\n- Increased refresh skew window to `15_000 ms`\n\nTap the repo path in the header to inspect the full Git diff.',
            },
          },
        },
      ],
    },
  };

  const timeZone = isZh ? 'Asia/Shanghai' : 'America/New_York';
  const tasks = [
    {
      id: 'task-digest',
      name: isZh ? '每日构建与依赖安全巡检' : 'Morning Build & Dependency Audit',
      agent: 'claude-acp',
      cwd,
      prompt: isZh
        ? '检查过去 24 小时新合并的 PR、构建状态与依赖漏洞，输出精简摘要并标出需要处理的事项。'
        : 'Review merged PRs, main branch build status, and security advisories from the last 24h.',
      schedule: { type: 'daily', times: ['08:30'], weekdays: [1, 2, 3, 4, 5], timeZone },
      configOptions: { model: 'claude-sonnet-4-6' },
      timeoutMinutes: 15,
      retries: 1,
      enabled: true,
      originSessionId: 'sess-diff',
      createdAt: minsAgo(24 * 60 * 7),
      nextRunAt: new Date(now + 12 * 3600_000).toISOString(),
      running: false,
      lastRun: {
        sessionId: 'sess-run-1',
        scheduledFor: minsAgo(90),
        startedAt: minsAgo(90),
        endedAt: minsAgo(88),
        status: 'success',
        summary: isZh
          ? '主分支构建通过，无高危依赖漏洞；发现 2 个可升级次版本。'
          : 'Main build green, 0 critical vulnerabilities; 2 minor package updates available.',
        attempt: 1,
      },
    },
    {
      id: 'task-pr',
      name: isZh ? '夜间回归测试与变更摘要' : 'Nightly Regression & PR Digest',
      agent: 'codex-acp',
      cwd,
      prompt: isZh ? '运行回归测试并整理今日提交。' : 'Run nightly regression suite and summarize commits.',
      schedule: { type: 'daily', times: ['23:00'], timeZone },
      configOptions: {},
      timeoutMinutes: 20,
      retries: 0,
      enabled: true,
      originSessionId: 'sess-dispatch',
      createdAt: minsAgo(48 * 60),
      nextRunAt: new Date(now + 6 * 3600_000).toISOString(),
      running: false,
      lastRun: {
        sessionId: 'sess-run-prev',
        scheduledFor: minsAgo(24 * 60),
        startedAt: minsAgo(24 * 60),
        endedAt: minsAgo(24 * 60 - 3),
        status: 'success',
        summary: isZh ? '无高危告警，产物体积减少 14 KB。' : 'No high-severity alerts; bundle shrank by 14 KB.',
        attempt: 1,
      },
    },
  ];

  const taskRuns = {
    'task-digest': [
      {
        sessionId: 'sess-run-1',
        scheduledFor: minsAgo(90),
        startedAt: minsAgo(90),
        endedAt: minsAgo(88),
        status: 'success',
        summary: isZh
          ? '主分支构建通过，无高危依赖漏洞；发现 2 个可升级次版本。'
          : 'Main build green, 0 critical vulnerabilities; 2 minor package updates available.',
        attempt: 1,
      },
      {
        sessionId: 'sess-run-2',
        scheduledFor: minsAgo(90 + 24 * 60),
        startedAt: minsAgo(90 + 24 * 60),
        endedAt: minsAgo(87 + 24 * 60),
        status: 'success',
        summary: isZh ? '全部 147 项测试通过，无新增告警。' : 'All 147 tests passed with zero new warnings.',
        attempt: 1,
      },
      {
        sessionId: 'sess-run-3',
        scheduledFor: minsAgo(90 + 48 * 60),
        startedAt: minsAgo(90 + 48 * 60),
        endedAt: minsAgo(88 + 48 * 60),
        status: 'success',
        summary: isZh ? '2 个构建通过，已标记 1 个过期分支待清理。' : 'All checks passed; flagged 1 stale branch.',
        attempt: 1,
      },
    ],
    'task-pr': [],
  };

  const gitStatus = {
    repo: cwd,
    branch: 'feat/token-refresh-lock',
    files: [
      { path: 'src/auth/refresh.ts', status: 'modified', insertions: 17, deletions: 4 },
      { path: 'test/auth-refresh.test.mjs', status: 'modified', insertions: 28, deletions: 2 },
    ],
    stats: { insertions: 45, deletions: 6, filesChanged: 2 },
  };

  const gitDiff = {
    path: 'src/auth/refresh.ts',
    diff: sampleDiff,
  };

  const scripts = {
    dispatchPrompt: isZh
      ? '直接重构一下，加上并发去重，并补单元测试。'
      : 'Refactor it to coalesce concurrent refreshes and add unit tests.',
    steerPrompt: isZh ? '顺便把提前量改成 15 秒。' : 'Also bump the skew window to 15s.',
    dispatchChunksBeforeSteer: isZh
      ? ['好的，我来修改 `src/auth/refresh.ts`，', '先提取 `#refreshOnce()` 并用 `#inflight` 复用同一刷新 Promise…']
      : ['Got it — updating `src/auth/refresh.ts` to ', 'extract `#refreshOnce()` and coalesce via `#inflight`…'],
    dispatchChunksAfterSteer: isZh
      ? ['\n\n收到，已同步把提前刷新窗口调成 **`15_000 ms`**。\n\n', '全部 **14 项单元测试通过**，无并发重复刷新。']
      : [
          '\n\nUpdated — also bumped the skew window to **`15_000 ms`**.\n\n',
          'All **14 unit tests pass** with zero duplicate refreshes.',
        ],
    approveFinishChunks: isZh
      ? ['\n\n测试全部通过（147/147），已成功推送至 `origin/release/v1.1`。']
      : ['\n\nAll 147 tests passed and pushed cleanly to `origin/release/v1.1`.'],
  };

  return {
    lang,
    home,
    cwd,
    hosts,
    configOptions,
    sessions,
    activeSessions: [
      {
        agent: 'claude-acp',
        sessionId: 'sess-approve',
        cwd,
        title: sessions[1].title,
        updatedAt: sessions[1].updatedAt,
      },
    ],
    pendingUserInputs: [{ method: 'agent_permission_request', params: pendingPermission }],
    sessionEvents,
    tasks,
    taskRuns,
    gitStatus,
    gitDiff,
    scripts,
  };
}
