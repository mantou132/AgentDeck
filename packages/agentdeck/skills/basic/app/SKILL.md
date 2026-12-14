---
name: app
description: Build a small mobile web app the user can open and use in the AgentDeck client. Use when the user asks to make an app, tool, tracker, mini game or other interactive screen for their phone, beyond what a one-off widget can hold; copy the bundled Gem + Tap UI template next to this file, build it to static files and answer with an `agentdeck-app` block holding the absolute path of `dist/index.html`.
---

# AgentDeck apps

The user reads your replies in the AgentDeck app, usually on a phone away from this machine. A page you build here opens full screen in the client, served read-only from this machine's files. Start from a template directory next to this file, chosen by what you build: `template` for tools, trackers and utilities, `template-game` for games and other full-screen play fields (dark canvas, title screen, pause / game-over sheets, best score, sound and haptics). Never restyle `template` into a game: its navbar, lists, light theme and scrolling page fight a full-bleed play field. Both use the same stack as AgentDeck's own client (Gem web components, Tap UI mobile components, Tailwind, Rsbuild), already set up for phone screens, safe areas and page navigation.

## Workflow

1. Copy the whole template directory (it includes a `.gitignore`) to a new directory in the working directory named after the app, e.g. `cp -R <this skill>/template ./habit-tracker` (`template-game` for a game). Never edit the template in place: it is rewritten whenever agentdeckd restarts. If the user points at an app made earlier, keep working in that one.
2. In a new app, fill `public/agentdeck.json`: `id` is 12 random lowercase letters and digits, starting with a letter (e.g. `k3m9q2xv7a1p`), set once and never changed, since it names the copy saved on the phone and its data; `name` is a short app name shown under the home screen icon; `description` is a short one-line summary of what the app does. Replace `public/icon.svg` with an icon for the app: square, filled to the edges (the phone rounds or crops the corners, so keep the main shape within the center two thirds), no text.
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

- Only static files are served: no dev server, backend or server-side routing. Keep data on the device with `localStorage` or IndexedDB. Network requests go out from the phone, so only public APIs that allow CORS work.
- External resources (CDN scripts, fonts, images) load from the phone's network; prefer npm packages bundled by the build.
- Each built file must stay under about 5 MB.
- If the host is windows ARM64, then unplugin-gem will not be used, so elements and variables should be imported manually, detail: https://github.com/mantou132/gem/issues/263
- The template requires Node.js (`pnpm` or `npm`). If neither is on `PATH`, check common version managers / install locations (nvm, fnm, volta, Homebrew, `/usr/local/bin`), or install Node.js LTS via the platform package manager (`brew install node`, `winget install OpenJS.NodeJS.LTS`, etc.) before continuing — do not fall back to a hand-written HTML page without the template.

## Project layout

- `src/main.ts` calls Tap UI's `initApp`, which renders the root page `<app-home>` into the global Stack; keep its `onRootClose`, which takes the app saved on the phone back to AgentDeck. Open more pages with `Stack.push({ content: html`<app-xxx .prop=${value}></app-xxx>` })` and go back with `Stack.pop()` or `<tap-navbar back default-back>`; pushed pages close with the edge swipe. For tabs, keep one root page with a `<tap-tabbar slot="footer">` and switch its content.
- `src/elements/<name>.ts` defines `<app-<name>>`. `unplugin-gem` auto-imports Gem APIs (`html`, `css`, `createStore`, decorators …), Tap UI elements (`<tap-*>`) and project elements (`<app-*>`) used in templates; import other things, such as `Stack` or `Toast`, explicitly.
- `src/sheet.ts`: `const close = openSheet({ header, body: html`<app-xxx @done=${() => close()}></app-xxx>` })` opens a bottom sheet above all pages (see `src/elements/home.ts`). Use it instead of `Sheet.open`, and pass only strings to `Dialog.open`: both render their body inside a shadow root, where Tailwind classes and the styles of `app-*` elements don't apply. `ActionSheet.open` and `Toast.open` are fine.
- `src/tailwind.css` holds the colors (light and dark through `light-dark()`) and replaces Tailwind's preflight with a reset that skips Gem elements; don't import `tailwindcss/preflight`, it strips the padding of Tap UI elements. `src/theme.ts` passes the colors to Tap UI.
- Tap UI's own texts (empty state, cancel …) are English; for another language add `loadLocale(import('@mantou/tap-ui/locales/zh'))` (from `@mantou/tap-ui/lib/locale`) to `main.ts`.

## Games (`template-game`)

Fastest path to a good game: edit only these, leave the rest.

- `src/model/game.ts`: the rules as pure functions over a plain state object (`createGame`, `stepGame(state, dt)`, an input function such as `dropBlock`). No DOM, so `node` can run it to check balance.
- `src/elements/play.ts`: `#update` (call the model, trigger `beep` / `tick` / `thud`, update HUD state only when values change), `#draw` (canvas, logical units), `#start` (pointer mapping to model input), `#finish` (game-over sheet). `startStage` in `src/stage.ts` already does canvas sizing, the frame loop and pointer coordinates; don't rewrite it.
- `src/elements/home.ts` title and a small themed decoration, `public/icon.svg`, `public/agentdeck.json`, and the palette: set `--grad-a` / `--grad-b` in `src/tailwind.css` (buttons, switch, title gradient follow), adjust the `.bg-game` gradient and `.orb` colors to match.

Rules the template already follows, keep them:

- Game screens are full-bleed: `tap-page` with `floatheader` + `<tap-navbar slot="header">` for the HUD (stays transparent over the canvas and handles top safe area automatically), and `disable-navigation` on the play screen only (leave it off on the title screen so edge-swipe returns to AgentDeck via `onRootClose`); keep a visible pause button. The title screen is the root page, the play field is pushed with `Stack.push`. For any custom safe-area padding, use `var(--safe-area-inset-*, env(safe-area-inset-*, 0px))` (never bare `env()`).
- Use Tap UI for behavior, `src/tailwind.css` for looks: never ship Tap UI's default look, a game must not look like a settings form. Gradient pill buttons, glass cells, gradient sheet and switch are already themed; new Tap elements need the same treatment (inspect their `part`s / theme tokens). Gradients everywhere: page (`bg-game`), canvas background, blocks, title (`text-grad`), score. Use Tap UI for everything that isn't the play field: `tap-button` (icon buttons: `round small` with `icons` from `@mantou/tap-ui/lib/icons`), `tap-cell-group` settings rows, `openSheet({ modal: true })` for pause and game over (the loop freezes while a sheet is open). Sheets cover the bottom third, so keep the play area's important part above 60% of the height.
- Sounds are synthesized in `src/feedback.ts`, haptics use `@tauri-apps/plugin-haptics` and fail silently outside the saved app.

Quality bar (this is what makes it feel like a game, not a demo):

- Juice on every input: a tone and haptic tick, a short animation (ring, flash, shake, floating label), pitch rising with a streak. Draw with gradients, `shadowBlur` glow and a subtle starfield or pattern instead of flat fills.
- Difficulty ramps with score, one tap or drag should be enough to play, and the first screen explains the control in a few words ("Tap to drop").
- Game over shows the score and best, and "Play again" restarts instantly.
- Check the result before replying: build, then if a headless browser is available (e.g. Playwright with a 390×844 viewport) screenshot the title, mid-game and game-over states and fix layout problems.

## Gem

Read `node_modules/@mantou/gem/AGENTS.md` before writing elements; it is the full guide, with an annotated example. In short:

- ES decorators and `#` private fields; `@template()` renders, `@effect` / `@memo` / `@mounted` replace lifecycle methods (`connectedCallback`, `render()`); no manual `customElements.define`.
- Inputs are `@attribute` / `@numattribute` / `@boolattribute` (no default values; use getters) and `@property`; never assign them from inside the element. Internal data goes in `createState`, shared data in `createStore` with `@connectStore`; events are `@emitter`.
- Templates are lit-html plus `v-if` / `v-else-if` / `v-else`; use `classMap` / `styleMap` instead of inline styles. Elements are Light DOM by default: style them with Tailwind utilities, or `css` + `@adoptedStyle` using `:scope`.

## Tap UI

Elements live in `node_modules/@mantou/tap-ui/elements/`; read the `.d.ts` of the element you use for its properties and events instead of guessing. Common ones: `tap-page`, `tap-navbar`, `tap-tabbar`, `tap-button`, `tap-cell-group` (lists and settings rows via `.items`; set `action: false` on rows that don't navigate, or they show a chevron), `tap-input`, `tap-switch`, `tap-checkbox`, `tap-radio`, `tap-select`, `tap-segmented`, `tap-stepper`, `tap-slider`, `tap-date-picker`, `tap-searchbar`, `tap-swipeout`, `tap-card`, `tap-empty`, `tap-badge`, `tap-tag`, `tap-carousel`. Navbar actions are `<tap-use slot="right" role="button" aria-label="…" .element=${icon}>` with an SVG string icon. Imperative APIs: `Toast.open('success', 'Saved')` (keep messages short), `ActionSheet.open` for choices and confirmations.

## Multiplayer rooms (`src/room.ts`) & QR scanner (`<kit-qr-scanner>`)

Both templates include `src/room.ts` (an E2EE star-topology room over AgentDeck's Relay, no backend required) and `src/kit/qr-scanner.ts` (auto-imported as `<kit-qr-scanner>`):

- **Host** (`await hostRoom<TOut, TIn>(existingCode?)`): owns authoritative game/app state (persisted in `localStorage` if resumable). Share `room.code` as a QR code (e.g. `qrcode` / `qrcode-generator`) and copyable text. Use `room.broadcast(publicState)` for shared state and `room.sendTo(peerId, secret)` for private data such as each player's hand in card/board games. Listen to `room.onPeerJoin(peerId)` to send a fresh state snapshot whenever a player joins or reconnects, and `room.onMessage((peerId, action) => …)` for player actions.
- **Guest** (`await joinRoom<TOut, TIn>(code)`): joins with the host's `room.code`, calls `room.send(action)` and listens to `room.onMessage(state => …)` and `room.onStatus(status => …)`. Both sides keep a stable `peerId` per room across reloads; call `room.close()` on cleanup.
- **QR scanner**: render `<kit-qr-scanner title="…" hint="…" @result=${(e) => join(e.detail)} @cancel=${…} @error=${…}></kit-qr-scanner>` when scanning a room code or any QR code in a saved app. Always also provide a manual code input fallback so joining works in host preview or regular browsers where native camera scanning is unavailable.

## Native Tauri plugins

When saved to the phone (iOS / Android), the app runs inside AgentDeck's Tauri webview with standard Tauri plugin access for: `@tauri-apps/plugin-haptics` (impact/notification/selection feedback & vibrate), `@tauri-apps/plugin-barcode-scanner`, `@vnidrop/tauri-plugin-share`, `tauri-plugin-add-to-calendar-api`, `tauri-plugin-tts-api`, and `tauri-plugin-stt-api`. `template-game` already wraps haptics in `src/feedback.ts`. Always guard calls with `try/catch` (or check `isTauri()` from `@tauri-apps/api/core`) so the app still works gracefully during host preview or in a regular browser.
