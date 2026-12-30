# AgentDeck Client (`packages/agentdeck`)

AgentDeck 客户端前端工程，结合 Tauri 2 提供移动端（Android / iOS）及桌面端体验；扩展复用其 `agent/transport` 与部分元素。

## 代码导航

- **启动与路由**：`main.ts` → `app.ts`；页面在 `pages/`，Stack 入口在 `navigation.ts`；深链 `state/deep-link.ts`（`agentdeck://app/<id>`、`agentdeck://a/<id>`、`https://agentdeck.xianqiao.wang/a/<id>`、`agentdeck://connect?...`）。原生直达链接在 `initApp` 前由 `handleLaunchLink` 同步拦截；未配对新装首次进入 `pages/settings.ts` 时，`#initOnboarding` 先调 `checkDeferredShareLink` 查官网 `/api/share-pending`（命中弹确认框，打开则直接返回不写 `RELAY_GUIDE_SEEN_KEY`），未打开时再弹 Relay 引导。
- **组件分层**：业务无关组件放 `kit/`（`kit-*` 前缀，仅依赖 `@mantou/tap-ui` 的 `theme` / `icons` / `locale` 与属性传参，不依赖 App 主题、Tailwind、i18n 或状态，便于跨项目复用）；业务元素扁平放 `elements/`（`deck-*` 前缀）；路由栈页面统一放 `pages/`。
- **状态**（`state/store.ts` 按变化频率拆成三个 store）：`agentdeckStore`（设置、连接）、`sessionsStore`（会话列表与 `runtimes`）、`messagesStore`（消息流，仅显示消息的元素连接，列表页不连）。会话生命周期在 `state/sessions.ts`，启动/重置在 `state/app.ts`，等待输入在 `state/user-input.ts`，远端授权在 `state/auth.ts` / `state/remote-auth.ts`，定时任务在 `state/tasks.ts`，保存的应用在 `state/saved-apps.ts`。
- **通信与加密**：`agent/transport.ts`、`agent/api.ts`、`agent/relay-codec.ts`、`agent/encryption.ts`、`agent/relay-store.ts`（IndexedDB，与扩展共用）。常量、存储键、`DATABASES`、`SUPPORTED_SKILLS` 统一在 `src/config.ts`。
- **ACP 与附件**：`session/events.ts`（reducer）、`session/elicitation.ts`、`attachment/`（与扩展共用，不依赖 App i18n/状态）、`composer/`（草稿与粘贴引用）。
- **持久化**：`lib/database.ts`（IndexedDB Store API，**`DATABASES` 中已有库名/store 名不得改动**）；`state/cache.ts` 缓存列表（`localStorage`）与最近会话快照（IndexedDB，LRU 30 条，用于冷启动秒开与增量追赶）。`state/config-options.ts` 分开保存可选项和新会话的显式默认值，已有会话以 daemon 返回的配置为准。新草稿先显示缓存，再通过 `agent_session_options` 按工作目录预查询，不等待查询完成即可发送。首次发送通过 `agent_session_create` 提交 `configValues`，按 daemon 返回的配置显示，若有 `configError` 则暂停发送。
- **原生插件**：FCM 推送 `state/push.ts`；语音识别/朗读 `lib/speech-recognition.ts` / `lib/speech-synthesis.ts`（仅移动端）；扫码 `kit/qr-scanner.ts`；日历 `elements/event.ts`；分享接收 `state/share.ts` / `crates/agentdeck/src/share.rs`。

## 关键约束与“为什么”

- **会话同步**：App 不持久化 in-flight；冷启动与切换 host 传 `ackHead: true`，挂载中会话页按 `(sinceEpoch, sinceSeq)` 增量追赶。换 host 清空本地远端状态但不停远端会话；只换 Agent 保留 runtime。未创建会话以 `pendingCreation` 判断（不看 `pending-` ID）；转正时先切页面到正式 ID 再 `discardPendingSession` 防重建，并用 `creatingTokens` 防创建中取消竞态。
- **跨端类型**：`src/bindings/` 由 daemon 用 `ts-rs` 生成（`cargo test -p agentdeck-daemon export_bindings`），已从 Biome 排除，不要手改；改 wire 类型先改 Rust 再重新生成。
- **连接与推送**：优先用 Relay presence 判断 host 在线状态（无 presence 时退回 `host_reconnected`）；自动重连期间不报连接/列表错误。`config.ts` 的 `MIN_DAEMON_VERSION` 只在需要 App 与 daemon 一起升级时调高。推送由 `@mantou/tauri-plugin-fcm` 暂存点击 `data`（经 `takeOpenedNotification` 取走），前台按当前打开会话过滤，点击支持自动切换到已知 host 与 agent。
- **渲染能力与 Skill**：`agentdeck-*` 代码块由 `lib/markdown.ts` 渲染；skill 源码在 `skills/<组>/<能力>/`（`_shared/deck/` 供课件/演讲模板共用；`app` 有 `template`（工具）与 `template-game`（全屏游戏）两套模板），构建时打成独立 `dist/skills.json`（随热更新发布，dev 改 skill 需重启），attach 时按内容哈希按需 `skills_install`。
  - 生成式 UI（`<gen-surface>`）：Agent 直接在 Markdown 回复中输出 `<gen-surface>...</gen-surface>`（由 `@mantou/gem-genui` 提供，无需代码块围栏、无 `<script>`、无沙箱），边输出边原生流式渲染；`session-timeline.ts` 监听 `gen-action` 转发 `send`，需用户激活且仅对最新回复生效。
  - 预览协议（`lib/js-protocol.ts`、`state/preview.ts`）：通过 `file_read` raw 提供主机文件（媒体 Range 走 `lib/range-cache.ts` 分块缓存；Android IPC 前转 base64 以免字节被序列化成数字数组）；失败必须返回带正文的 404 HTML（WebKit 对空 404 不触发 iframe `load`）。`edge-to-edge` / `headerless` 预览在 doctype 后内联安全区脚本（`lib/safe-area.ts`）。
  - 保存的小应用（`agentdeck-app` 协议，`state/saved-apps.ts`）：打开时主窗口导航过去（iOS 重启会清空跨域 iframe 存储），请求 `/__agentdeck/exit` 返回；支持经官网 `/api/share` 预签名 S3 分享与导入。
- **地图**（`elements/map.ts`、`pages/map.ts`、`lib/map.ts`）：国内走高德（官网 `/api/amap/*`，全链路 GCJ-02），海外走 Apple Maps（官网 `/map` 与 `/api/map-snapshot`），不可用时降级 MapLibre + OSM（`tauri://` 下需显式设 worker 地址）。
- **页面进场、布局与手势**：Stack 动画由 JS 逐帧驱动，请求返回后渲染的重页面需等 `tap-page` 首次 `full-show` 后再渲染（并关 `trackVisibility`）。滚动交给 `tap-page` 自身，不另包滚动容器。宽 ≥ 800 且高 ≥ 500 时双栏。语音对话（`elements/voice-chat.ts`）按住录音期间在 window 捕获阶段拦截 pointer move，防 Sheet 拖拽抢占。
- **Sheet 投影与 WebKit 坑**：`Sheet.open` 的 body 经 patch 渲染到 light DOM 再 slot 投影，以绕开 WebKit 27 `@scope` 失效 bug（[Bug 327165](https://bugs.webkit.org/show_bug.cgi?id=327165)）。相关临时补丁在 `patches/@mantou__tap-ui@*.patch`，上游发版后删除。
- **Android / iOS 原生约束**：
  - Android：`google-services.json` 严禁放服务账号私钥；包名统一为 `com.mantou.agentdeck`。
  - iOS：更新图标同步 `LaunchIcon`；**不能直接用 `xcodegen` 覆盖 `project.pbxproj`**（tauri 会改写它，需同步 `project.yml` 后合并增量）；tauri 只给含 `_iOS` 的 target 设签名团队与版本，Share Extension 团队写死、版本靠构建前脚本从 App `Info.plist` 拷贝，通过 App Group `group.com.mantou.agentdeck` 传文件并以 `agentdeck://share` 唤起。

## 常用命令

- `pnpm run dev` / `pnpm run build` / `pnpm run test`（构建支持 `ASSET_PREFIX` 与 `DIST_DIR` 环境变量，供官网 `/app` 静态挂载；默认输出 `/` 与 `dist/` 给 Tauri）
- `pnpm run test:e2e`：Playwright e2e（本地手动跑，需 `E2E_PAIRING_ID`）。
- `pnpm skill-eval [skill …] [--all]`：本地手动跑 skill 评测（不进 CI；默认跑最近 tag 以来改过的 skill，报告在 `~/SkillEval/`）。
- `pnpm run tauri android dev`：Android 联调。
