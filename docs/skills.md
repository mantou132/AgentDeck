# AgentDeck Skills

AgentDeck ships skills with the app. Each skill is a folder containing a `SKILL.md` file and, where needed, templates or other resources. The app sends enabled skills to `agentdeckd` when it attaches to a host; the daemon makes them available to agents through the integration each agent supports.

The source files are in [`packages/agentdeck/skills`](https://github.com/mantou132/AgentDeck/tree/main/packages/agentdeck/skills).

## Basic

| Skill | What it does |
| --- | --- |
| `app` | Builds a small mobile web app that opens inside AgentDeck. |
| `calendar-event` | Creates a phone-calendar event card for the user to review and save. |
| `chart` | Produces charts, diagrams, and formulas rendered in the AgentDeck conversation. |
| `courseware` | Builds interactive math courseware and lesson plans for classroom use. |
| `map` | Shows places, routes, and tracks on an interactive map. |
| `presentation` | Writes a timed talk and creates an offline slide deck, with optional audience interaction. |
| `preview` | Opens a locally built web page or prototype in AgentDeck. |
| `scheduled-task` | Schedules unattended work on the host and reports the result in a new session. |
| `session-suggestions` | Offers a follow-up task as a one-tap new-session card. |
| `travel` | Plans and maintains an itinerary, including route, lodging, meals, and costs. |
| `widget` | Embeds a small interactive widget directly in a reply. |

## Desktop

| Skill | What it does |
| --- | --- |
| `job` | Helps search and apply for jobs, prepare application materials, and track progress. |
| `live-screen` | Shows a live view of an iOS Simulator, Android device or emulator, or browser tab the agent is working with. |

## Agent compatibility

AgentDeck currently makes skills available in two ways:

- **ACP session-level directories:** When an agent advertises `sessionCapabilities.additionalDirectories`, the daemon sends the enabled skill directories with each `session/new` or `session/load` request. This is scoped to that session; agents that don't advertise the capability don't receive these directories.
- **Process-level environment/configuration:** Some agents need an agent-specific launch-time setting instead of the ACP capability. AgentDeck currently uses this for CodeBuddy Code (`CODEBUDDY_SESSION_SKILL_DIRS`), its built-in Free agent (OpenCode skill paths in its launch configuration), Cursor (one `--plugin-dir` per skill before `acp`), and Grok Build (one `--plugin-dir` per skill). Each plugin declares a unique `agentdeck-<skill>` name in `.agents/.cursor-plugin/plugin.json`, avoiding collisions between the plugin directories. This is configured for the agent process, not independently for each session, so it presents every skill the host offers rather than only the ones enabled on the client. Plugin directories are additive: the user's own plugins remain available alongside AgentDeck's.

Cursor does not currently integrate either delivery method. GitHub Copilot CLI also does not currently receive AgentDeck-managed skills. These statements are about AgentDeck's integration, not the agents' own skill features.
