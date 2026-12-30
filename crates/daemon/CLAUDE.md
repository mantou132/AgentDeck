# AgentDeck Daemon (`crates/daemon`)

后台守护服务 `agentdeckd`：管理本地 ACP Agent，提供文件与 Git 接口，经 Relay 连接多台远端设备。

## 代码导航

- `src/main.rs`：CLI 与前台运行入口。
- `src/pair.rs`：`agentdeckd pair`（alternate screen 展示配对二维码与 Pairing ID，超时/按键/新设备连入自动清屏）；首次初始化与 `reset` 在未传 `--pairing-id` 的交互终端下自动进入。
- `src/app_data.rs`：唯一的本地存储布局定义（`AppPaths` / `AgentPaths`），无文件系统副作用，写入与清理共用同一套路径。
- `src/config.rs`：Pairing ID、Relay 默认值与 `daemon.json` 持久化。普通启动合并已有配置；`reset` 重建配置但保留 `features` 与 `agents`。
- `src/custom_agents.rs`：`custom_agents.json` 读写与 `agentdeckd agent list/add/remove`（拒绝内置 id `free`，启动 Agent 与 attach 时重读）。
- `src/daemon.rs`（`daemon/`）：生命周期、单例锁 `daemon.lock`、`reset` 编排与平台自启（LaunchAgent / systemd --user / Windows 计划任务）。**macOS plist 内容未变且已加载时 `start` 不重写、`restart` 用 `launchctl kickstart -k`**（重写会反复弹系统“后台项目已添加”通知）；`stop` 删除 plist。
- `src/doctor.rs`（`doctor/{service,logs,redact}.rs`）：`agentdeckd doctor [--json]` 只读脱敏诊断，外部命令与网络探测均带超时且单项隔离。
- `src/awake.rs`：防自动睡眠（默认与 reset 后为 `never`；`active` 在任一回合运行时保持唤醒，最后一个回合结束或最近一次 RPC 收发后满 1 小时释放，以较晚者为准）。
- `src/browser.rs`：`agentdeckd browser`，优先复用 PATH 中已有 `browser4agent`；若使用托管副本则检查 GitHub Releases 最新版本并自动更新（离线/失败时回退已有副本），随后委托 `browser4agent --setup skills` 完成 setup（由 browser4agent 自身检测扩展连接并在未安装时打开扩展商店）；`browser -- <参数>` 跳过更新/setup/扩展检查，把参数原样传给 browser4agent 执行一次并透传退出码（优先 PATH，其次托管副本）。
- `src/extension.rs`：`agentdeckd extension`，在 `127.0.0.1` 随机端口提供内置配对 HTML 与一次性 token 接口；只打开本地配对页（`?agentdeck_pair=1&token=…`），页面回报是否已安装扩展（`/ready?installed=`），未安装时由命令行自动打开官网 `/extension`（按 UA 跳转商店）；扩展在本地同源读取 Pairing ID 与自定义 Relay（默认 Relay 不下发）并写入扩展存储，配对成功后退出。
- `src/startup_hints.rs`：启动提示（开放 `desktop` 时检查 `browser4agent`）。
- `src/remote_auth.rs`（`remote_auth/{browser,handoff,runner}.rs`）：统一远端授权底座与 `RemoteAuthManager`（`auth_start` / `auth_cancel` / `auth_state`），覆盖 ACP Agent 登录与外部 CLI 授权（`BROWSER`/`open`/`xdg-open` shim、localhost 回调 / 外链 / Device Code 路由，以及授权成功后的 daemon 侧自动续跑）。
- `src/acp_agent/`：
  - `acp_agent.rs`（`types.rs`、`error_classifier.rs`）/ `runtime.rs`：ACP 客户端入口、对外协议类型、基于决策模型的业务错误分类（本地快路径 + 远端 Clef 决策接口 + 超时降级）与共享子进程生命周期（`AcpRuntime`）。会话创建和恢复时由 daemon 统一应用配置。仅在 Agent 声明 `sessionCapabilities.options` 时使用 `session/options` 预查询及 `session/new`、`session/load` 批量传参，否则按原流程逐项设置。
  - `login.rs`（`login/{command,remote}.rs`）：CLI `login`/`logout`/`open` 与 ACP 远端登录计划/执行（接入 `remote_auth::RemoteAuthManager`，成功后重启 `AcpRuntime`）。
  - `session.rs`（`session/event_log.rs`）/ `meta.rs`：会话 actor（`(epoch, seq)` 有界事件日志、流式 chunk 合并、多端订阅、后台回合与未作答请求）与主机级元数据 `session_meta.json`（reset 保留）。会话配置只持久化用户指定且 Agent 确认的键值，ACP 重新加载时按当前可用选项恢复，完整选项列表只留在内存。
  - `catalog.rs` / `provision.rs`（`provision/{binary,npx}.rs`）/ `process.rs`：Agent 注册表（后台刷新不阻塞启动）、环境组装、预编译下载与跨平台进程树终止（Unix 进程组 `SIGKILL`、Windows Job Object）。托管二进制发现新版时先启动已装版本、后台下载，完成后按空闲回收规则停止旧 runtime 供下次切换并清理旧版本；清理跳过仍被 runtime 使用、manifest 指向和正在后台下载的目录（`free` 与 `opencode` 共用安装目录，更新 `opencode` 时两者同时标记回收）。npx 型 agent 用 `npx-manifest.json` 记录上次缓存的精确 package 列表并以 `--prefer-offline` 启动，registry 升级时后台预热新版到独立的 npx 缓存目录，完成后更新 manifest 并触发空闲回收（仅长驻 runtime 触发后台更新）；自定义 agent 的 `command` 不受影响。
- `src/agent_rpc.rs`（`agent_rpc/{files,git,prompt}.rs`）：远端 RPC 入口、`peer_attach`（版本与 `--features` / `--agents` 过滤、返回 `customAgents`、`allowedAgents` 与 `restrictedFeatures`）、文件/Git 接口与 prompt 组装。
- `src/relay.rs`（`relay/{codec,encryption}.rs`）与 `src/peer.rs`：单 Relay 连接多设备复用（`remote_peers_v1.json`）、ephemeral 请求追踪、二进制帧编解码与 XChaCha20-Poly1305 + HKDF-SHA256 端到端加密。`handle_with_bytes` 将原始字节放传输层二进制帧（`result.data`，不做 base64）；ACP `AuthRequired` 统一附 `code: "auth_required"` 与 `authMethods`（含建会话与后台回合），供 App 弹出登录引导。
- `src/push.rs`：FCM 推送（`response_complete` 与 `input_request`；正文由 App 原生本地化，新增类型需同步原生文案；`data.host` 用 Pairing ID 的 SHA-256 前 8 字节，不泄露密钥）。
- `src/screen_capture.rs`（`screen_capture/{ios,android,browser}.rs`）：单帧、实时推流（静止帧哈希过滤、`replace_key` 出队前/Relay 两级覆盖与控制消息优先、`screen_stream_ack` 滑动窗口流控与旧端限速兜底）与点击输入；`browser:` 推流优先走 `browser4agent` 本地 `/screencast`（CDP `Page.startScreencast` 二进制流）与 `/screencast/input`，旧版 `browser4agent` / Firefox / DevTools 打开时降级限速 `screenshot_tab`（浏览器抓帧与推流的显示器唤醒/保活由 `browser4agent` 自身负责）。Xcode 的 `simctl -` 会写出 `./-` 文件，故 iOS 截图保留短生命周期临时文件。
- `src/render_skills.rs`：skill 安装（`versions/<hash>/`，保留最新 3 个版本，`{{LEARNED_PATH}}` 指向跨版本 `learned/<能力>/learned.md`，`.agents/.claude-plugin/plugin.json` 声明唯一 `agentdeck-<能力>`）、`--features` 过滤与活跃快照变更检测；`mounted/` 是 DSH 经 `DSH_BUNDLED_SKILL_DIR` 扫描的稳定根，按客户端已启用且允许的 skill 软链到当前版本的 `<能力>/.agents/skills/<能力>`；daemon 不内置 skill 与组名。
- `src/tasks.rs`（`tasks/schedule.rs`）：无人值守定时任务（每 30s 对挂钟时间防睡眠漂移，错过 ≤ 6h 补跑、更早跳过；`daily` 按保存时的 IANA `timeZone` 计算，内部用 UTC；运行中任务会话拒绝 `agent_session_open`，自动放行权限、问题 30 分钟超时拒绝；打开任务关联会话时经系统提示注入任务配置）。
- `src/logger.rs`：按天滚动日志 `logs/agentdeckd.YYYY-MM-DD.log`（保留 7 天，默认 `info`，支持 `RUST_LOG`，仅 `run` 初始化）。

## 关键约束与“为什么”

- **跨端类型**：发给 App 的 wire 类型（`RpcErrorCode`、`AgentEvent`、`SessionStateUpdate`、`AuthMethodInfo`）由 `ts-rs` 从 Rust 导出到 `packages/agentdeck/src/bindings/`，`cargo test -p agentdeck-daemon export_bindings` 重新生成，CI 校验生成物无漂移；该目录不要手改。
- **信任模型**：Pairing ID 是唯一凭证，所有设备共享密钥与会话；文件/Git 接口**无目录限制**。`start` / `restart` / `status` / `run` 默认不输出 Pairing ID，仅 `agentdeckd pair` 展示。
- **工具图片瘦身**：转发 `tool_call` / `tool_call_update` 前删除 base64 图片数据，防止截图撑爆有序 Relay 队列。
- **文件附件**：上传文件落盘至系统临时目录 `agentdeck-attachments/` 并以 `file://` ResourceLink 交给 Agent，**不用 ACP blob resource**（`claude-agent-acp` 会丢弃）。
- **内置 `free` 与进程级 skill**：`free` 复用托管 `opencode`，用 `OPENCODE_*` 变量隔离，**不用 XDG 变量**（会污染 Agent 执行的子命令）。不声明 `additionalDirectories` 或声明了也不当作 skill 源的 Agent 分两类：`opencode`/`free`、`codebuddy-code`、`github-copilot-cli`、`grok-build` 走进程级参数/环境变量挂载，按客户端已启用 skill 过滤，在 `peer_attach`/`skills_install` 变更时通过空闲回收机制停止旧 runtime（对已订阅的空闲会话广播 `agent_session_recycled`，由客户端下次操作时无感重载）；`dsh` 经 `DSH_BUNDLED_SKILL_DIR` 指向动态同步的 `mounted/`，免重启生效。
- **会话指令与 Agent 兼容**：
  - 面板上下文、全局共享记忆（`memory.md`，上限 100 行 / 4 KB，reset 保留）等指令一律经 `_meta.systemPrompt.append` 与 `_meta.antigravity.systemPrompt.append` 下发（不用 MCP instructions；OpenCode/`free` 会忽略）。
  - `_meta.claudeCode` 开启 `promptSuggestions` 并以 `skillOverrides` 关闭 Claude 自带 `dataviz`（与 chart 冲突），Codex 用 `CODEX_CONFIG` 关闭 `visualize`。
  - 子代理按 ACP `unstable_subagents` 归属根会话；`initialize` 附 `_meta["opencode/child-session-updates"]: true` 兼容 OpenCode。
  - 等待权限/问题时暂停空闲计时；定时任务超时拒绝权限时必须选 `reject_once` / `reject_always`（直接取消会让 `claude-agent-acp` 报错）。
- **reset**：停服持锁后删除 `remote_peers_v1.json`、`logs/`、`agents/*/install/`，轮换 `adk1_` ID，保留已装 Agent、历史、`--features` 与 `--agents`。

## 常用命令

- `cargo check -p agentdeck-daemon` / `cargo test -p agentdeck-daemon` / `cargo build --release -p agentdeck-daemon`
- CLI 用法以 `agentdeckd --help` 为准。

## npm 分发（`npm/`）

- 主包 `agentdeckd` 通过精确版本 `optionalDependencies` 引用六个平台包（darwin/linux/windows × arm64/x64），无 postinstall；平台映射在 `npm/platforms.mjs`，新增平台同步 Release matrix。
- 推送 `v*` tag 由 `release.yml` 经 OIDC Trusted Publisher 发布（先平台包后主包，预发布 `next`、正式 `latest`）。
- Windows MSVC 构建启用静态 CRT，避免依赖 VC++ Redistributable。
