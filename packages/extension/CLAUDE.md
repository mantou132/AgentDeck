# AgentDeck Extension (`packages/extension`)

基于 Extension.js 与 Manifest V3 构建的浏览器扩展（支持 Chrome Side Panel 与 Firefox Sidebar），源码为 TypeScript（manifest 与 HTML 直接引用 `.ts` 入口）。

处于维护模式：只修 bug、跟随 App 共享代码的改动，新功能优先做在 App。

## 架构与核心文件

- `pages/agent-panel.html` & `pages/agent-panel.ts`：核心交互面板，Side Panel 与 DevTools 共同复用；状态与消息类型在 `pages/agent-panel/types.ts`。
- `shared/agent-storage.ts`：扩展设备 ID（`chrome.storage.local`）；Relay outbox 与游标用 App 的 `agent/relay-store.ts`（IndexedDB）。
- `content-scripts/pair.ts`：仅在 daemon 内置配对页（路径 `/` 且带 `?agentdeck_pair=1&token=…`）运行，使用同源一次性 token 接口读取 Pairing ID 与自定义 Relay 并写入 `agent_panel_state`；页面据此标记判断扩展是否已安装，`background.ts` 在安装时刷新该页面，让新 content script 生效。
- `shared/agent-session-store.ts`：本地会话状态与配置持久化（`relayId` / 自动配对得到的 `relayUrl` / 会话 / 默认 Agent）。可选项与草稿中主动选择的默认值分开保存，已有会话以 daemon 返回的配置为准。新草稿先显示缓存，再通过 `agent_session_options` 按工作目录预查询，不等待查询完成即可发送。首次发送通过 `agent_session_create` 提交 `configValues`，按 daemon 返回的配置显示，若有 `configError` 则暂停发送。
- **类型**：`agentdeck/*` 经 `tsconfig.json` 的 `paths` 指向 App 源码，API 与附件等类型直接复用 App 定义；`extension-env.d.ts` 由 Extension.js 生成。
- **通信架构**：直接复用 `agentdeck/agent/transport`（`agentApi` / `startTransport`，冷启动传 `ackHead: true`），经 `relay-client-ts` 接入 Relay 服务与 Daemon 通信；使用幂等 `agent_session_open(sinceEpoch, sinceSeq)` 订阅并增量同步当前会话、重连时经 `agent_active_sessions` 对账后台活跃会话与未作答权限、短 RPC `agent_prompt` 发起回合，并响应 `agent_session_event` / `agent_session_state` / `agent_user_input_resolved`。
- **附件**：读取、线上格式、消息与历史中的附件解析复用 `agentdeck/attachment/*`，粘贴引用复用 `agentdeck/composer/references`（规则见 App 文档）；扩展没有 file-viewer，主机文件只显示为附件条。
- **等待用户输入**：`agent_permission_request` 只接本地已有会话并显示权限卡片，选择或取消都经 `agent_user_input_respond` 作答；权限状态由 daemon 持有，面板卸载时不取消远端权限，其他设备作答或回合结束时经 `agent_user_input_resolved` / `turn_ended` 关闭。面板没有问题卡片，仅对当前已订阅的面板会话收到 `agent_elicitation_request` 时以 decline 作答，不干预其他设备的会话。面板不显示子代理会话：带 `childSessionId` 的会话事件直接忽略。
- **浏览器上下文**：建会话时 `panelContext` 携带当前 tab 的 `tabId` 与 `url`；Daemon 经本机 browser4agent 核实是同一浏览器后才注入浏览器提示词；扩展渲染能力提示词始终注入。

## 平台与构建约束

- **CSP 限制**：严禁远程脚本；Prism 代码高亮与 Diff 样式均使用 `public/vendor/` 本地镜像。
- **图标**：只提供 32（工具栏用，图形裁紧）与 128（四周 16px 透明边距），其他尺寸由浏览器缩放。
- **多端构建**：`pnpm run build` 同时打包 Chromium 与 Firefox 产物至 `dist/`。

## 常用命令

- `pnpm run dev`：启动 Chrome 扩展调试环境。
- `pnpm run build`：构建 Chromium 与 Firefox 扩展（`dist/chrome`、`dist/firefox`）。
- `pnpm run test`：运行单元测试；`test/register.mjs` 为源码的无扩展名导入补 `.ts`（`node_modules` 中的补 `.js`）并把 `agentdeck/*` 指向 App 源码，由 Node 直接剥离类型运行。
