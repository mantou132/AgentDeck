# AgentDeck Skills

AgentDeck ships built-in skills with the app. Each skill is a folder with a `SKILL.md` file and, when needed, templates or helper resources. When the app connects to a host, it syncs enabled skills to `agentdeckd`, which makes them available to agents through the integration each agent supports.

You don't need to memorize commands to use a skill—just ask in plain language. Display skills are enabled by default, while workflow skills are off by default until you turn them on in the app's settings. Host operators can also restrict what a machine exposes with `--features` (for example, `--features basic` on a headless server).

Source files live in [`packages/agentdeck/skills`](https://github.com/mantou132/AgentDeck/tree/main/packages/agentdeck/skills).

## Display & Interactive Cards

These skills turn replies into interactive cards, previews, or actions inside the AgentDeck app. All of them belong to the `basic` group except `live-screen` (`desktop`).

| Skill                 | Group   | What you get in the app                                                                                                                                                                                                                     | Example prompt                                                                |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `chart`               | Basic   | Interactive charts (Apache ECharts), diagrams (Mermaid), and LaTeX math rendered directly in a reply.                                                                                                                                       | _"Plot our weekly signups as a line chart."_                                  |
| `map`                 | Basic   | Map cards with named markers and real-road routes that open full screen when tapped.                                                                                                                                                        | _"Show a walking route from the Bund to Yu Garden."_                          |
| `widget`              | Basic   | Lightweight interactive UI inline in a reply—calculators, what-if sliders, filterable comparisons, checklists, or buttons that send your choice back to the agent.                                                                          | _"Build a quick mortgage calculator slider."_                                 |
| `preview`             | Basic   | Opens a static HTML page, prototype, report, or build output (`dist/index.html`) from your host in an in-app browser over the encrypted relay.                                                                                              | _"Build the landing page and show me a preview."_                             |
| `calendar-event`      | Basic   | A prefilled event card (one-off or recurring) that opens your phone's calendar editor so you can review and save it.                                                                                                                        | _"Add my flight tomorrow at 13:00 to my calendar."_                           |
| `tool-auth`           | Basic   | A one-tap authorization card for CLI tools and scope upgrades (such as `gh auth refresh -s workflow`), reusing remote Device Code, phone browser, or `browser4agent` live-screen flows and automatically continuing the session on success. | _(Offered automatically when a CLI tool needs sign-in or additional scopes.)_ |
| `scheduled-task`      | Basic   | A one-tap card that schedules recurring or delayed unattended runs on `agentdeckd` using the same agent, directory, and session settings.                                                                                                   | _"Every weekday at 9:00, summarize unread emails."_                           |
| `session-suggestions` | Basic   | A one-tap card that opens a fresh session with a ready-to-run prompt for follow-up work, unrelated bugs, or parallel tasks.                                                                                                                 | _(Offered automatically when the agent spots separate follow-up work.)_       |
| `live-screen`         | Desktop | Live stream of an iOS Simulator (view-only), Android emulator or device, or browser tab (via `browser4agent`), with direct tap input on Android and browser screens.                                                                        | _"Launch the Android emulator and show me the login screen."_                 |

> **Choosing the right visual format:** use `chart` for data and diagrams, `widget` for small inline tools inside a reply, `preview` for static web pages built in a project, `app` for standalone multi-screen mobile tools you want to keep on your phone, and `live-screen` to inspect a running simulator, device, or browser tab on your host.

## Workflow Skills

These skills handle multi-step or multi-session work and are turned on individually in the app's settings. Except for `app` (which builds inside your chosen project directory), they keep a structured workspace on your host machine and preserve cross-session preferences and notes (`learned/<skill>/learned.md`) across skill updates.

### Mini Apps (`app` · Basic)

Builds a standalone mobile web app tailored for phone screens, safe areas, and touch navigation. Tools and trackers start from a Tap UI app template; games start from a separate full-screen game template (dark canvas play field, title screen, pause / game-over, best score, sound and haptics). Requires `preview` to be enabled.

- **Preview or save to your phone:** the agent builds static files and replies with an app card. You can preview it directly from your host, or save a copy onto your phone.
- **How saved apps work offline:** saving copies the built static bundle into local storage on your phone. Once saved, the app runs completely independently—your host computer does not need to be online or connected. Only static files are served (no host backend); any network requests go directly from your phone.
- **Optional shared backend:** ask the agent to deploy a Worker to your Cloudflare account for features like asynchronous multiplayer games. For example, _“Build a chess game where friends can take turns even when my phone is offline. Deploy the backend to my Cloudflare account.”_ Authorize Wrangler on the host. Shared copies and updates use the same backend. Players need network access for online features and the creator pays any Cloudflare usage charges.
- **Leaderboards:** a casual leaderboard can accept self-reported scores. For server-verified scores, ask the agent to replay player inputs on the server or have the server run the match and calculate the result. Replay alone cannot rule out bots.
- **Persistent on-device data:** each app has a stable `id` and isolated storage (`localStorage` / IndexedDB) on your phone, so your data stays intact across restarts and app updates.
- **Home screen access & returning to AgentDeck:** open saved apps from AgentDeck's settings, or launch them straight from your home screen—via pinned shortcuts on Android or the AgentDeck home-screen widget on iOS. Saved mini apps run inside AgentDeck itself (not as separate system apps), so when you're in a mini app and want to switch back to AgentDeck, swipe back from the screen edge on its home screen.
- **Continuing to edit:** AgentDeck remembers which host, agent, and project directory built each saved app. From Settings, you can start a new session in that folder to ask for changes; when the agent rebuilds and sends a new app card, saving it again updates the copy on your phone without wiping its data.
- **Try asking:** _"Make a habit tracker mini app I can save on my phone."_ or _"Make a catch-the-orbs game I can play on my phone."_

### Presentation (`presentation` · Basic)

Prepares a talk from brief to stage-ready delivery—both a speech script timed to your slot and a single-file offline HTML slide deck that opens in any browser.

- **Optional live audience interaction:** audience members can scan a QR code on their phones to vote, submit words to a word cloud, rate the talk, ask and upvote questions, send emoji reactions, or join a lucky draw. See a [live presentation demo](/demo/presentation.html).
- **Workspace:** `~/Presentations/<YYYY-MM-DD>-<topic>/` (`sources/`, `brief.md`, `script.md`, deck source, built `<title>.html`, and `notes.md`).
- **Try asking:** _"Help me prepare a 15-minute tech sharing talk on local-first apps with live audience Q&A."_

### Interactive Math Courseware (`courseware` · Basic)

Designed for primary and junior high school (grades 1–9 / K–9) math teachers preparing classroom materials or open classes.

- **Two formats:** single-file interactive whiteboard links for exploring one concept (such as unfolding a 3D cuboid, dragging a number line, or adjusting linear function sliders), or full offline lesson decks with hands-on manipulatives (fractions, clocks, geoboards, function graphs, dynamic geometry, algebra tiles), exercises, scan-to-answer, and a structured lesson plan (`plan.md`).
- **Workspace:** `~/Courseware/<YYYY-MM-DD>-<topic>/` (`sources/`, `brief.md`, `plan.md`, deck source, built `<topic>.html`, and `notes.md`).
- **Try asking:** _"Make an interactive 3D cuboid net demo for 5th-grade math class."_

### Travel Planning (`travel` · Basic)

Turns your dates, budget, and destination ideas into a concrete itinerary and keeps it updated before and during the trip.

- **What it covers:** day-by-day routes, sights, opening hours and booking windows, lodging, meals, fuel or charging stops for road trips, packing lists, and live cost tracking, paired with `map` cards for easy navigation on your phone.
- **Workspace:** `~/Trips/<YYYY-MM>-<place>/` (`brief.md`, `plan.md`, `costs.json`, and `notes.md`).
- **Try asking:** _"Plan a 5-day family road trip around Western Sichuan in October with a ¥8,000 budget."_

### Job Search (`job` · Desktop)

Runs an end-to-end job search from your phone using the browser and mailboxes reachable on your host machine.

- **What it covers:** captures your background and preferences, builds tailored HTML and PDF resumes (supporting both local and overseas markets), checks reachable job sites and mailboxes, searches and applies in batches, and tracks every application's status.
- **Workspace:** `~/JobSearch/` (`sources/`, `profile.md`, `preferences.md`, `resume/`, `applications.json`, and `notes.md`).
- **Requirements:** requires host desktop access (such as `browser4agent` or local mail tools) to interact with job sites and mailboxes.
- **Try asking:** _"Help me update my resume for senior frontend roles and track my applications."_

## Agent Compatibility

AgentDeck delivers skills automatically depending on what each agent supports:

### Per-session delivery (ACP `additionalDirectories`)

- **Agents:** Claude Code, Antigravity, and other agents that load skills from the `additionalDirectories` they advertise.
- **Client toggles:** Supported. Sent on each `session/new` and `session/load` with only the skills enabled on the client (filtered by host `--features`).

### Process-level configuration

Configured when the agent process starts with the client's enabled skills (filtered by host `--features`). When you toggle skills or update skill versions in the app, `agentdeckd` automatically recycles these agents as soon as they become idle so the next action launches them with the updated skills—no manual restart needed.

- **OpenCode (`opencode` and `free`):** `OPENCODE_CONFIG_CONTENT` (`skills.paths`)
- **CodeBuddy Code:** `CODEBUDDY_SESSION_SKILL_DIRS`
- **GitHub Copilot CLI:** `COPILOT_SKILLS_DIRS`
- **Grok Build:** `--plugin-dir` (additive with your own plugins, using unique `agentdeck-<skill>` plugin names)
- **DeepSeek Harness (`dsh`):** `DSH_BUNDLED_SKILL_DIR` points at a daemon-managed `mounted/` root whose entries link to the current version's enabled skills; skill toggles and version updates take effect without restarting the agent.

### Not yet integrated

- **Cursor** and agents without either mechanism. Cursor's ACP mode does not currently accept external skill directories.

These notes describe AgentDeck's automatic skill delivery only; each agent's own built-in skill discovery continues to work normally.
