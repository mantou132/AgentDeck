# 发布

- 推送 `vX.Y.Z` tag 触发全部发布，版本号取自 tag：Daemon → npm / Homebrew（`mantou132/homebrew-tap`）/ Scoop（`mantou132/scoop-bucket`）/ WinGet / GitHub Release；扩展发布到 Chrome、Edge、Firefox 商店；Android 提交 Google Play；iOS 经 fastlane 提交 App Store（已有版本在审或待发布时停在提交前，审核结束后重跑该 job）。GitHub Release 始终保留完整 Daemon / 扩展资产（保证 `releases/latest/download/*` 完整），各外部发布渠道（npm / 包管理器 / 扩展商店 / Android / iOS）按距上一个 `v*` tag 的路径变更自动跳过未改动目标（`workflow_dispatch` 始终全量执行）。npm 实现见 `crates/daemon/CLAUDE.md`。
- Playground 镜像（`docker-playground.yml`）：tag 触发时仅在 daemon 或 `docker/playground/` 有变更时构建；若本次 tag 发布了新版 daemon，先等 npm 上出现该 tag 的 `agentdeckd`（最多 40 分钟）再构建，否则用 `latest`；push main / 手动触发仍装 `latest`（可指定版本）。
- push 到 main 时 iOS 上传 TestFlight（版本号为最新 tag 的下一个 patch）并分发给公开链接所在的外部测试组「朋友」；商店资料与首次上架清单见 `distribution/appstore/`。
- macOS Daemon 用 Developer ID 证书签名（identifier `com.agentdeck.daemon`，使隐私授权在升级后保留），证书不可用时退回 ad-hoc。
- 前端热更新（`crates/agentdeck/src/frontend_update.rs`）：Release 附带 `agentdeck-frontend-<native id>.tar.gz`（native id 为 `crates/agentdeck` 与 `Cargo.lock` 的 git 哈希），App 下载同 id 的更新包，下次启动生效，未经 `frontend_update_ready` 确认的包回退。原生层改动会换 id，只能走商店。热更新只用于修复与小改动，新功能仍走商店审核。
- 可选：打 tag 前更新 `distribution/whatsnew/`（每种语言不超过 500 字符）作为 Google Play 与 App Store 更新说明，App 更多设置中的版本更新记录也读这些文件。更新前把旧说明按其版本存到 `history/`（如 `history/whatsnew-en-US-0.8.0`）；不能放在 `whatsnew/` 根目录，Google Play 上传会把根目录下所有 `whatsnew-*` 文件名当语言代码提交。
- 所需 Secrets 以各 workflow 文件中的引用为准。

- 如果某个正式 tag 已提交移动端或扩展商店、但 Daemon 尚未发布，保留 tag 和现有 Release。只修复 Daemon 后，手动从 main 运行 Release，设置 `recover_tag` 为该已存在的最新正式 tag。工作流补齐 Daemon、npm、扩展下载资产和包管理器，不重提审移动端/扩展，不覆盖已有资产，并在 Release 说明记录实际修复 commit。Playground 如因等 npm 超时，待 npm 就绪后重跑原 tag 的失败 job。
