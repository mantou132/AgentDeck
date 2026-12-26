---

name: app
description: Build a standalone mobile web app, tracker, tool, or mini game when a one-off inline widget isn't enough. Supports optional Cloudflare Workers for shared data and server-side game rules.
---

# AgentDeck apps

The user reads your replies in the AgentDeck app, usually on a phone away from this machine. A page you build here opens full screen in the client, served read-only from this machine's files. Start from a template directory next to this file, chosen by what you build: `template` for tools, trackers and utilities, `template-game` for games and other full-screen play fields (full-bleed canvas, pause / game-over sheets, sound and haptics). Never restyle `template` into a game: its navbar, lists, and scrolling page fight a full-bleed play field. Both use the same stack as AgentDeck's own client (Gem web components, Tap UI mobile components, Tailwind, Rsbuild), already set up for phone screens, safe areas and page navigation.

## Workflow

1. Copy the whole template directory (it includes a `.gitignore`) to a new directory in the working directory named after the app, e.g. `cp -R <this skill>/template ./habit-tracker` (`template-game` for a game). Never edit the template in place: it is rewritten whenever agentdeckd restarts. If the user points at an app made earlier, keep working in that one.
2. In a new app, fill `public/agentdeck.json`: `id` is 12 random lowercase letters and digits, starting with a letter (e.g. `k3m9q2xv7a1p`), set once and never changed, since it names the copy saved on the phone and its data; `name` is a short app name shown under the home screen icon; `description` is a short one-line pitch written for end users/players (never technical jargon like WebRTC, Canvas, or sync details). Replace `public/icon.svg` with an icon for the app: square, filled to the edges (the phone rounds or crops the corners, so keep the main shape within the center two thirds), no text.
3. Install dependencies with the package manager available (`pnpm install`, else `npm install`).
4. Replace the example (`src/store.ts`, `src/elements/*`; for a game also `src/model/game.ts`, keep the rules there and the drawing in `play.ts`) with the app, keeping `src/sheet.ts`, and update `AGENTS.md` with the app's structure and `localStorage` / IndexedDB schema so future sessions opened in this directory can iterate on it directly. Run `npm run build` (it also generates `src/auto-import.d.ts`), then `npx tsc -p .`, and fix every error.
5. Reply with a short note on what to try and the app block (absolute path). The user can preview it from this machine, or save it on the phone to use without this machine:

````markdown
```agentdeck-app
/Users/me/project/habit-tracker/dist/index.html
```
````

After each change, rebuild and send the block again; a copy saved on the phone changes only when the user saves it again from the new block.

## Limits

- AgentDeck serves a static client. Default to on-device `localStorage` or IndexedDB. Requests originate on the phone, so external APIs must be reachable over HTTPS and support CORS. For persistent shared data or server-side rules, see the Cloudflare workflow below.
- External resources (CDN scripts, fonts, images) load from the phone's network; prefer npm packages bundled by the build.
- Each built file must stay under about 5 MB.
- If the host is windows ARM64, then unplugin-gem will not be used, so elements and variables should be imported manually, detail: https://github.com/mantou132/gem/issues/263
- The template requires Node.js (`pnpm` or `npm`). If neither is on `PATH`, check common version managers / install locations (nvm, fnm, volta, Homebrew, `/usr/local/bin`), or install Node.js LTS via the platform package manager (`brew install node`, `winget install OpenJS.NodeJS.LTS`, etc.) before continuing — do not fall back to a hand-written HTML page without the template.

## Optional Cloudflare backend (both templates)

Use `room.ts` alone for live sessions where the host can own state. For shared data that outlives the host or rules that players cannot override, use the creator's Cloudflare account when authorized. Respect existing backend choices. If deployment or the target account is unclear, clarify before creating remote resources. Mention potential usage charges. Players never need Cloudflare access.

1. **Keep one backend across installs and updates.** Put Worker code and Wrangler config in `server/` outside the client build. Reuse the existing account, Worker, bindings and data. For new projects use a stable name such as `agentdeck-<manifest id>`. Check for collisions before deploying. Record the endpoint, bindings, schema, migrations and deployment commands in the project's `AGENTS.md`.
2. **Expose actions.** Validate the caller's session, membership, inputs and allowed state transition in the Worker. Derive player identity server-side. Keep storage bindings private. App IDs, URLs, CORS and embedded keys cannot prove a request came from an unmodified app. For restricted games use invitations and per-player sessions. If using Relay, treat peer messages as hints and reconcile with authoritative server state.
3. **Choose storage by consistency.** For multiplayer games route each match to a stable Durable Object with SQLite storage. Validate and commit each turn atomically, rejecting stale or duplicate moves. Use D1 for relational data and Workers KV for read-heavy data that tolerates stale reads. Add only the bindings needed.
4. **Test locally.** Use project-local Wrangler in `server/` with `wrangler dev` and local bindings. Test two clients sharing state, unauthorized actions and concurrent writes. Handle CORS preflight and actual requests from both preview and saved WebViews. Type-check the Worker separately and run `wrangler deploy --dry-run`.
5. **Deploy when authorized.** Verify the target with `wrangler whoami` and the project config. Prefer a scoped host-side API token. If sign-in is needed, use the `tool-auth` skill for `wrangler login` when available. Never request tokens in chat or include secrets in source, logs or the client bundle. Apply compatible migrations and run `wrangler deploy` for backend changes. Older installed clients may still use the previous API.
6. **Verify and deliver.** Smoke-test the deployed HTTPS API, then rebuild the client with its stable public endpoint and send the app card. Shared copies use that same backend. If deployment is blocked, report what ran locally and what remains. A phone cannot reach the host via localhost.

### Leaderboards and game rules

Choose the scoring model from the requested stakes. If unclear, ask whether self-reported scores are acceptable. Document the choice in the project's `AGENTS.md` and tell the user how scores are verified when delivering the game.

- **Casual friends leaderboard:** when self-reporting is acceptable, let players submit scores directly to the Worker. Validate membership, format and rate limits. Label scores as self-reported. Authentication alone cannot verify a score.
- **Replayable challenges:** share deterministic rules from `src/model/game.ts` between client and Worker. Have the Worker issue a single-use run ID bound to the player, seed and rules version. Accept a bounded input log, replay legal actions from the server's initial state and compute the score there. Use fixed simulation ticks for timed games and check elapsed time against the server clock. Commit the result and consume the run atomically. Test a valid replay, a forged total, illegal inputs and duplicate submission. Replay verifies a possible run, not human play.
- **Competitive matches, hidden information or rewards:** keep authoritative state, clocks and private randomness on the server. Accept player actions, validate them against current state and compute results and rewards there. Send each player only their permitted view.

## Project layout

- `src/main.ts` calls Tap UI's `initApp`, which renders the root page `<app-home>` into the global Stack; keep its `onRootClose`, which takes the app saved on the phone back to AgentDeck. Open more pages with `Stack.push({ content: html`<app-xxx .prop=${value}></app-xxx>` })` and go back with `Stack.pop()` or `<tap-navbar back default-back>`; pushed pages close with the edge swipe. For tabs, keep one root page with a `<tap-tabbar slot="footer">` and switch its content.
- `src/elements/<name>.ts` defines `<app-<name>>`. `unplugin-gem` auto-imports Gem APIs (`html`, `css`, `createStore`, decorators …), Tap UI elements (`<tap-*>`) and project elements (`<app-*>`) used in templates; import other things, such as `Stack` or `Toast`, explicitly.
- `src/sheet.ts`: `const close = openSheet({ header, body: html`<app-xxx @done=${() => close()}></app-xxx>` })` opens a bottom sheet above all pages (see `src/elements/home.ts`). Use it instead of `Sheet.open`, and pass only strings to `Dialog.open`: both render their body inside a shadow root, where Tailwind classes and the styles of `app-*` elements don't apply. `ActionSheet.open` and `Toast.open` are fine. Because apps always run full screen inside AgentDeck's edge-to-edge webview, `tauri-plugin-edge-to-edge` updates `--keyboard-height` on `:root` when the soft keyboard opens: `<tap-sheet>` (via `openSheet`) and `<tap-dialog>` already handle this, whereas any custom bottom sheet, modal dialog, or bottom-pinned input must lift itself and constrain `max-height` by `max(0px, calc(var(--keyboard-height, 0px) - var(--safe-bottom)))` (with a `0.25s cubic-bezier(0.2, 0, 0, 1)` transition) so the keyboard never covers the input.
- `src/tailwind.css` holds the colors (light and dark through `light-dark()`) and replaces Tailwind's preflight with a reset that skips Gem elements; don't import `tailwindcss/preflight`, it strips the padding of Tap UI elements. `src/theme.ts` passes the colors to Tap UI.
- Tap UI's own texts (empty state, cancel …) are English; for another language add `loadLocale(import('@mantou/tap-ui/locales/zh'))` (from `@mantou/tap-ui/lib/locale`) to `main.ts`.

## Games (`template-game`)

The template is a neutral engineering scaffold (`stage.ts` for DPR canvas sizing, frame loop and pointer coordinates; `sheet.ts` for modal sheets; `feedback.ts` for Web Audio + haptics; `room.ts` for multiplayer; `voice.ts` for optional WebRTC voice chat). **Design each game's look, layout, sound and loop from scratch for its theme** — never ship every game as a dark neon gradient with glowing shapes and the same "Title / Best / Play" menu.

### Art direction & variety

Before writing code, commit to a cohesive visual & audio identity that fits the game's genre (both light and dark themes are equally welcome — update `color-scheme` in `src/tailwind.css` and `colorScheme` in `src/theme.ts` together):

- **Board, card & word games**: warm wood, felt, or paper-textured light surfaces, crisp ink typography, subtle physical drop shadows, short woody/tactile knock sounds.
- **Casual, puzzle & match games**: bright sunlit or pastel toy palettes, chunky rounded geometry, juicy squash-and-stretch, pentatonic/marimba chimes.
- **Retro & arcade**: crisp pixel art (`ctx.imageSmoothingEnabled = false`), tight 4–8 color palette, monospace HUD, 8-bit square/triangle waves.
- **Minimal, zen & strategy**: high-craft monochrome or 2-ink editorial/Bauhaus aesthetic, generous negative space, crisp geometric motion.
- **Action, sci-fi & rhythm**: high-contrast dark stage, sharp motion trails, kinetic lighting, punchy synth percussion.

Vary the structure too:

- **Entry screen**: don't force a static title screen when unnecessary — board/puzzle games can open straight onto the playable board or a compact mode/difficulty picker; action games can run a live animated canvas behind the title; level-based games can show a stage selector.
- **Core loop**: not every game is an endless high-score chaser. Use handcrafted levels/puzzles, turn-based AI or pass-and-play / `room.ts` multiplayer, pick-1-of-3 upgrades, or physics toys when they fit better.
- **Audio & juice**: customize `src/feedback.ts` timbres to the material instead of reusing generic beeps. Pair inputs with fitting feedback (haptic tick, squash/recoil, ripple, particles, floating labels, pitch rising on streaks).

### Architecture & rules

- `src/model/game.ts`: pure functions over a plain state object (`createGame`, `stepGame(state, dt)`, input handlers). No DOM, so `node` can run it to check rules and balance.
- `src/elements/play.ts`: `#update` (step model, trigger sounds/haptics, update HUD state only when values change), `#draw` (canvas in logical units), `#start` (`startStage` from `src/stage.ts` — don't rewrite the resize/loop plumbing), `#finish` (end sheet).
- Full-bleed layout & landscape safe areas: `tap-page` with `floatheader` + `<tap-navbar slot="header">` for the HUD (transparent over the canvas, handles top safe area), and `disable-navigation` on the play screen only (leave it off on the root screen so edge-swipe returns to AgentDeck via `onRootClose`); keep a visible pause/menu button. Both portrait and landscape are supported: use the template's 4-side safe-area helpers (`.safe-p`, `.safe-px`, `.safe-py`, or `--safe-top/right/bottom/left`, backed by `var(--safe-area-inset-*, env(safe-area-inset-*, 0px))`) so side notches / Dynamic Island and home indicators never clip HUD or controls in landscape. `startStage` also exposes `size.landscape` and optional `minHeight` scaling.
- Optional virtual controller (`<kit-virtual-pad>`): `template-game` includes `src/kit/virtual-pad.ts` (auto-imported as `<kit-virtual-pad>`). **Prefer direct touch (tap, drag, swipe) for puzzles, cards, board, and casual games**; use `<kit-virtual-pad>` only for action/arcade games that need simultaneous movement + aiming or action triggers (e.g., twin-stick shooters, tank battles, platformers). It handles multi-touch `pointerId` isolation, floating/fixed left stick (`mode="floating" | "fixed"`, `snap="free" | "4way" | "8way"`), right action buttons or second aim stick (`right-mode="buttons" | "twin-stick"`), cooldown fill via `.actions`, 4-side portrait/landscape safe areas, and zero-allocation frame polling via `pad.input` (`move`, `aim`, `pressed`) alongside `@move` / `@aim` / `@actiondown` / `@actionup` events.
- Restyle Tap UI in `src/tailwind.css` (`::part()`) and `src/theme.ts` so buttons, cells, switches and sheets belong to the game's art direction rather than looking like a settings form. Use `openSheet({ modal: true })` for pause and game-over (the loop freezes while open; sheets cover the bottom third, so keep key action above 60% height).
- Make controls obvious on first sight, make restart instant, and before replying build + run `npx tsc -p .` — if a headless browser (e.g. Playwright, 390×844) is available, screenshot the entry, mid-game and game-over states to verify layout and contrast.

## Gem

Read `node_modules/@mantou/gem/AGENTS.md` before writing elements; it is the full guide, with an annotated example. In short:

- ES decorators and `#` private fields; `@template()` renders, `@effect` / `@memo` / `@mounted` replace lifecycle methods (`connectedCallback`, `render()`); no manual `customElements.define`.
- Inputs are `@attribute` / `@numattribute` / `@boolattribute` (no default values; use getters) and `@property`; never assign them from inside the element. Internal data goes in `createState`, shared data in `createStore` with `@connectStore`; events are `@emitter`.
- Templates are lit-html plus `v-if` / `v-else-if` / `v-else`; use `classMap` / `styleMap` instead of inline styles. Elements are Light DOM by default: style them with Tailwind utilities, or `css` + `@adoptedStyle` using `:scope`.

## Tap UI

Elements live in `node_modules/@mantou/tap-ui/elements/`; read the `.d.ts` of the element you use for its properties and events instead of guessing. Common ones: `tap-page`, `tap-navbar`, `tap-tabbar`, `tap-button`, `tap-cell-group` (lists and settings rows via `.items`; set `action: false` on rows that don't navigate, or they show a chevron), `tap-input`, `tap-switch`, `tap-checkbox`, `tap-radio`, `tap-select`, `tap-segmented`, `tap-stepper`, `tap-slider`, `tap-date-picker`, `tap-searchbar`, `tap-swipeout`, `tap-card`, `tap-empty`, `tap-badge`, `tap-tag`, `tap-carousel`. Navbar actions are `<tap-use slot="right" role="button" aria-label="…" .element=${icon}>` with an SVG string icon. Imperative APIs: `Toast.open('success', 'Saved')` (keep messages short), `ActionSheet.open` for choices and confirmations.

## Multiplayer rooms (`src/room.ts`) & QR scanner (`<kit-qr-scanner>`)

Both templates include `src/room.ts` (an E2EE star-topology room over AgentDeck's Relay, no backend required), `src/voice.ts` (zero-dependency WebRTC P2P Mesh audio over `room.ts`), and `src/kit/qr-scanner.ts` (auto-imported as `<kit-qr-scanner>`):

- **Relay-only host** (`await hostRoom<TOut, TIn>(existingCode?)`): owns authoritative game/app state (persisted in `localStorage` if resumable). Share `room.code` as a QR code (e.g. `qrcode` / `qrcode-generator`) and copyable text. Use `room.broadcast(publicState)` for shared state and `room.sendTo(peerId, secret)` for private data such as each player's hand in card/board games. Listen to `room.onPeerJoin(peerId)` to send a fresh state snapshot whenever a player joins or reconnects, and `room.onMessage((peerId, action) => …)` for player actions.
- **Guest** (`await joinRoom<TOut, TIn>(code)`): joins with the host's `room.code`, calls `room.send(action)` and listens to `room.onMessage(state => …)` and `room.onStatus(status => …)`. Both sides keep a stable `peerId` per room across reloads; call `room.close()` on cleanup. On startup, check `new URLSearchParams(location.search).get('room')` and auto-join when present so a shared link with `?room=<code>` drops friends straight into the room.
- **QR scanner**: render `<kit-qr-scanner title="…" hint="…" @result=${(e) => join(e.detail)} @cancel=${…} @error=${…}></kit-qr-scanner>` when scanning a room code or any QR code in a saved app. Always also provide a manual code input fallback so joining works in host preview or regular browsers where native camera scanning is unavailable.
- **Voice chat (`src/voice.ts`)**: for 2–8 player party/social games, expose voice as a room-level toggle that defaults to off (so face-to-face or external-voice groups aren't cluttered), and when enabled attach `const voice = createVoiceRoom(room, { muted: false })` to either `hostRoom` or `joinRoom` (it reuses `room.ts`'s E2EE signaling channel without polluting `room.onMessage`). Always call `await voice.join()` inside a user tap handler so iOS Safari / WKWebView unlocks microphone and audio playback; use `voice.setMuted()` / `voice.setPushToTalk(active)` for mute or walkie-talkie UX, `voice.onSpeaking((peerId, speaking) => …)` for live avatar speaking indicators, `voice.onPeers(…)` for connected voice peers, and `voice.destroy()` on cleanup.

## Native Tauri plugins

When saved to the phone (iOS / Android), the app runs inside AgentDeck's Tauri webview with standard Tauri plugin access for: `@tauri-apps/plugin-haptics` (impact/notification/selection feedback & vibrate), `@tauri-apps/plugin-barcode-scanner`, `@vnidrop/tauri-plugin-share`, `tauri-plugin-add-to-calendar-api`, `tauri-plugin-tts-api`, and `tauri-plugin-stt-api`. `template-game` already wraps haptics in `src/feedback.ts`. Always guard calls with `try/catch` (or check `isTauri()` from `@tauri-apps/api/core`) so the app still works gracefully during host preview or in a regular browser.
