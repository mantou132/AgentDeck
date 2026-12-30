# AgentDeck Website (`packages/website`)

官网落地页 `https://agentdeck.xianqiao.wang`，[Gemkit](https://gemkit.gemjs.org/zh/guide/) 应用：构建时预渲染为静态页面，客户端水合。

## 结构

- `src/pages/index.ts`：落地页，`title` / `meta` 按语言输出。导航与页脚共用 `src/lib/site-links.ts` 的文档链接，`gem-link` 和 `gem-active-link` 使用不带语言前缀的站内路径。
- `src/pages/_error.ts`：共用的错误页，未知路由返回品牌化 404。
- `src/app.client.ts`：让获得键盘焦点的 Gem 链接响应 Enter 键。
- `src/app.server.ts`：全局 `handle`，把 `*.md` 路径 301 到去掉扩展名的地址（自动保留语言前缀），让 `docs/` 中给 GitHub 用的相对链接在官网可用；同时把带语言前缀的 `/zh/app` 301 到 `/app`。
- `src/pages/extension.ts`（`extension.server.ts`）：`/extension` 按 UA 302 到 Chrome / Edge / Firefox 扩展商店（移动端与未知 UA 显示手动链接），供 `agentdeckd extension` 的安装按钮使用；商店地址在 `src/lib/extension-store.ts`。
- `src/pages/(docs)/`：路由分组（不改变 URL）承载文档页（`privacy`、`cloud-setup`、`agent-login`、`skills`、`comparison`），由 `_layout.ts` 复用导航、页脚和 `.prose` 样式，`_doc.ts` 复用正文渲染；同名的 `*.server.ts` 在 `load` 中用 `marked` 渲染根目录 `PRIVACY_POLICY.md` 与 `docs/` 对应 Markdown（`src/lib/markdown.server.ts`）。文档只有英文，其他语言由 `https://translate.709922234.workers.dev` 机器翻译并显示提示；页面通过 `src/lib/html.ts` 的 `htmlTemplate` 把 HTML 作为静态模版渲染。修改 Markdown 后刷新页面即可，不是模块。
- `src/pages/live/`：扫码互动的观众页 `/live`（不进导航、noindex）。只负责按链接 `#<room>.<key>` 加入房间，显示主讲人发来的 HTML（`_frame.ts`：sandbox iframe + `live` 桥），显示编号与弹出提示；内容、二维码与编号分配都在主讲人端，即课件与演讲 skill 模板共用的 `packages/agentdeck/skills/_shared/deck/live.js`（协议与原理见同目录 `README.md`）。`_protocol.ts` 的消息类型要与它同步，Relay 指向 `wss://api.xianqiao.wang/agentdeck/ws`。Gemkit 跳过 `_` 开头的文件和目录，页面专用模块以 `_` 开头放在页面目录里。
- `src/pages/map/`、`src/pages/api/map-snapshot.server.ts` 与 `src/pages/api/amap/`：给客户端使用的地图服务——海外地点用 `/map`（noindex，直连 Apple MapKit JS，使用 `APPLE_MAPKIT_JS_TOKEN`）和 `/api/map-snapshot`（代理 Apple Web Snapshots，使用 `APPLE_MAPKIT_SNAPSHOT_TOKEN`）；国内地点用 `/api/amap/resolve`（高德 POI 搜索 + 真实道路路径规划）与 `/api/amap/snapshot`（高德静态图），均使用服务端环境变量 `AMAP_WEB_KEY`（高德 Web 服务 Key）。三个环境变量配在 Vercel 项目中。
- `src/pages/a/[id].ts`（`[id].server.ts`）、`src/pages/api/share.server.ts`、`src/pages/api/share-pending.server.ts` 与 `src/lib/s3.server.ts`：分享小应用落地页 `/a/<id>`（独立泛域名 `https://a-<id>.xianqiao.wang/` iframe 直接预览；微信内点顶栏挂 `#open` 并弹右上角引导，跳系统浏览器后自动弹下载卡并经 `sessionStorage` 保留下载态；Android 附 APK 兜底；桌面端只展示商店下载）、预签名 S3 上传接口 `/api/share`（≤ 20 MiB，`app.tar.gz` / `meta.json` / `icon.png`，使用 `SHARE_S3_ACCESS_KEY` / `SHARE_S3_SECRET_KEY` 及可选 `SHARE_S3_ENDPOINT` / `SHARE_S3_BUCKET` / `SHARE_S3_REGION`）与 Deferred Deep Link 短时匹配接口 `/api/share-pending`（按 `sha256(ip:os:screen)` 写 S3 `_pending/`，5 分钟 TTL，一次性消费）。
- `src/elements/`：`app-*` 元素自动导入；`stores`（商店徽章）、`cmd`（可复制的命令）、`video`（点击后才加载 YouTube 播放器）。
- `src/locales/`：`en.json` 为默认语言（`/`），`zh.json` 为 `/zh/`；导航中的语言链接用 `localizePath` 切换。富文本用 Gem i18n 的 `$1<文字>` 占位，在模板中传入渲染函数。
- `src/index.html`：HTML 模板与全站 `<meta>`；`src/global.css`：CSS 变量与 body 样式；`public/`：原样拷贝的静态资源。
- `rsbuild.config.ts`：构建时通过 `agentDeckAppPlugin`（位于 `pluginGemkit` 之前）以 `ASSET_PREFIX=/app/` 把 `packages/agentdeck` 静态构建到 `dist/web/app`，由 Gemkit / Vercel 直接静态托管 `/app`。
- `.gemkit/` 由 `rsbuild dev` / `rsbuild build` 生成（已被 Git 忽略），`tsconfig.json` 继承它；根目录 `prepare` 在 `pnpm install` 后构建官网，所以安装后即可运行 tsc。

## 部署

Vercel 项目的 Root Directory 设为 `packages/website`，push 到 main 自动部署；Gemkit 在 Vercel 上构建时自动输出 `.vercel/output`，不需要 `vercel.json`。Relay（`/ws`、`/health`）与推送服务（`/push`）已迁移到 `api.xianqiao.wang/agentdeck/*`，老版本过渡期结束后 `agentdeck.xianqiao.wang` 可直接指向 Vercel。

## 常用命令

- `pnpm run dev`：带 SSR 与 HMR 的开发服务器。
- `pnpm run build`：构建到 `dist/web`（预渲染页面）与 `dist/server`。
- `pnpm run start`：本地预览构建产物。
