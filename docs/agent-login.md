# Agent Login and Authentication

Agents keep their own credentials: Claude Code, Codex, Cursor, and the rest sign in with their vendor account or an API key. AgentDeck never stores those credentials. It asks the agent which sign-in methods it supports, then drives the one you pick—either from the app or on this computer.

## Sign in from the app

When an agent returns an ACP `AuthRequired` error, the app shows a **Sign in** action on the error banner or error state instead of a generic reload prompt. That covers listing sessions, creating a session, loading an existing session, and rejected prompts or background runs.

- Only one sign-in per agent runs at a time; starting a new one cancels the previous attempt, and unfinished attempts time out after 5 minutes.
- When the agent advertises multiple methods, the app lets you choose one first.
- After a successful remote sign-in, the daemon restarts that agent's process automatically so the new credentials apply right away without restarting `agentdeckd` (API-key sign-in authenticates the active connection directly).

How each method behaves:

| Method                 | What the app does                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API key                | Opens a password field. The key travels over the encrypted relay and is passed to the agent only for authentication.                                                                             |
| Device code            | Shows the code with a **Copy** button, an **Open Browser** button for the verification URL, and a **Cancel** button.                                                                             |
| Browser URL            | Opens the sign-in page directly in your phone's browser.                                                                                                                                         |
| Local browser callback | Opens the sign-in page on the computer through `browser4agent` and switches to a live view of that browser tab so you can complete sign-in; the tab closes automatically when the flow finishes. |
| CLI command            | Shows `agentdeckd agent login <agent>` with a **Copy** button to run on the computer when sign-in cannot be driven remotely.                                                                     |

The live browser view requires [`browser4agent`](https://github.com/mantou132/browser4agent) to be installed, configured, and reachable from the daemon host, and requires the host to allow the `desktop` / `live-screen` feature (not restricted by `--features`, such as `--features basic`). Get the [latest release](https://github.com/mantou132/browser4agent/releases/latest); see the [cloud setup guide](cloud-setup.md#3-install-and-configure-browser4agent-b4a) for a Linux example. It shares only the sign-in browser tab, not the host's entire desktop. If `browser4agent` is unavailable or `desktop` is restricted, localhost-callback flows fall back to the CLI command prompt. Device-code and non-localhost sign-in links do not need `browser4agent` and open on your phone instead.

Legacy plaintext Pairing IDs send traffic unencrypted, so API keys are only protected on encrypted `adk1_` pairings.

## Sign in on the computer

Every sign-in method is also available from the CLI:

```sh
agentdeckd agent login claude-acp           # sign in (prompts if multiple methods exist)
agentdeckd agent login opencode --method opencode-login
agentdeckd agent logout cursor
agentdeckd agent open claude-acp --version  # launch the agent's interactive CLI
```

`login`, `logout`, and `open` resolve the agent with the exact same command `agentdeckd` uses for sessions—your working CLI on `PATH` when present for binary agents, otherwise the daemon's managed binary, or the registry `npx` / `uvx` package or custom agent command—so you always sign in to the same installation the app runs. Launcher prefixes such as `npx -y <pkg>`, `uvx <pkg>`, and `cmd /D /C <script>` are preserved.

- `login` prefers the ACP `authMethods` the agent advertises:
  - A terminal method runs with the resolved binary; its arguments append to the agent's full launch command (for example `kimi-code acp --login`), unless they restate an ACP launch flag (such as Junie's `--acp=false`), in which case they replace it.
  - An API-key method prompts for the key in the terminal and calls ACP `authenticate`.
  - A standard agent auth method calls ACP `authenticate` directly.
- If the agent advertises no `authMethods`, `login` falls back to stripping the ACP launch flag (`acp`, `--acp`, `--acp=true`, or `agent stdio`) and launching its interactive CLI. Cursor automatically gets a `login` subcommand; other CLIs are opened as-is so you can sign in manually, and pure ACP adapters report an error.
- When `agentdeckd` is already running, CLI sign-in runs outside the daemon process; run `agentdeckd restart` afterward so the running daemon picks up the new credentials.
- `logout` uses the ACP `logout` request when advertised. Otherwise it derives a command from the terminal login arguments (`login` becomes `logout` and trailing login-only flags are dropped), and only Cursor gets a hardcoded `logout` subcommand.
- `open` strips the ACP arguments and launches the interactive CLI (including `free`, which opens its isolated managed OpenCode CLI). ACP-only adapters that do not bundle an interactive CLI report an error and point you to `login`.

The built-in `free` agent does not require sign-in (`login` and `logout` are no-ops).

## Special cases

Three agents need handling beyond the generic rules:

- **Cursor** (`cursor`) advertises no `authMethods`. Both remote sign-in and `agentdeckd agent login cursor` still run `<binary> login`, and `agentdeckd agent logout cursor` runs `<binary> logout`. Other agents without `authMethods` are never given a guessed subcommand.
- **Claude Code** (`claude-acp`) bundles the Claude Code CLI behind `--cli`. `agentdeckd agent open claude-acp` adds that flag, and its login arguments (`--cli auth login --claudeai`) are turned into `--cli auth logout` on logout.
- **OpenCode** (`opencode`) otherwise falls back to free models without returning `AuthRequired`. When `opencode auth list` reports no authenticated providers, the daemon surfaces `AuthRequired` on session listing and remote sign-in runs `opencode auth login opencode --method device` (use `agentdeckd agent login opencode` on the computer to add other providers).

## Built-in Agent Reference

Use the exact agent ID with `agentdeckd agent login`, `logout`, and `open`:

| Agent              | ID                   | Typical remote sign-in         | Notes                                                                                                                                                                                        |
| ------------------ | -------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Free               | `free`               | None required                  | Uses isolated managed OpenCode free models.                                                                                                                                                  |
| Claude Code        | `claude-acp`         | Phone browser                  | Supports `login`, `logout`, and `open` (`--cli`).                                                                                                                                            |
| Codex              | `codex-acp`          | Host browser (`browser4agent`) | Uses a localhost OAuth callback; falls back to CLI without `browser4agent`.                                                                                                                  |
| GitHub Copilot     | `github-copilot-cli` | Phone browser / Device code    | —                                                                                                                                                                                            |
| Cursor             | `cursor`             | Phone browser                  | Uses `cursor-agent login` / `logout` fallback.                                                                                                                                               |
| Google Antigravity | `antigravity-acp`    | Host browser (`browser4agent`) | Uses a localhost OAuth callback; ACP-only (`open` unsupported).                                                                                                                              |
| OpenCode           | `opencode`           | Phone browser / Device code    | Surfaces `AuthRequired` when no provider is signed in and signs in to the `opencode` provider via device code; run `agentdeckd agent login opencode` on the computer to add other providers. |
| Qwen Code          | `qwen-code`          | Computer CLI                   | If `agentdeckd agent login qwen-code` fails, run `agentdeckd agent open qwen-code` and use `/auth` inside the CLI.                                                                           |
| Kimi Code          | `kimi-code`          | Phone browser                  | May continue reporting `AuthRequired` if the account has no active subscription.                                                                                                             |
| Junie              | `junie`              | Host browser (`browser4agent`) | Terminal auth replaces `--acp=true` with `--acp=false`.                                                                                                                                      |
| Grok Build         | `grok-build`         | Computer CLI                   | Its browser launch is not intercepted remotely; `logout` is unsupported.                                                                                                                     |
| CodeBuddy Code     | `codebuddy-code`     | Phone browser                  | —                                                                                                                                                                                            |
| Qoder CLI          | `qoder`              | Phone browser                  | `logout` is unsupported.                                                                                                                                                                     |
| Pi                 | `pi-acp`             | Computer CLI                   | Note the ID is `pi-acp` (not `pi`); configure credentials on the computer if it does not report `AuthRequired`.                                                                              |
| DeepSeek Harness   | `dsh`                | Phone (API key)                | Built in via npx (Node.js ≥ 22.15); the first start downloads its dsh runtime. Reuses keys saved in the dsh Web UI; DeepSeek Account login is not available remotely.                        |

Custom agents added via `agentdeckd agent add` and any other ACP registry agents follow the same generic rules (including `_meta["api-key"]` prompts when advertised).

## Troubleshooting

- **The agent says its login expired.** Sign in again from the app, or run `agentdeckd agent login <agent>` on the computer (followed by `agentdeckd restart` if the daemon is already running). Being signed in to a vendor's desktop app does not always mean the CLI is signed in.
- **Sign-in succeeded, but the app still asks to sign in.** Some agents (such as Kimi Code or Qwen Code) still return `AuthRequired` when the signed-in account has no active subscription or quota. Otherwise, run `agentdeckd restart` and check the daemon logs—some agents only pick up refreshed credentials in a new process.
- **No Sign in button appears in the app.** The button only appears when the agent returns ACP `AuthRequired`. Agents that fall back to free models (like `opencode`) or return generic errors instead of `AuthRequired` will not trigger it—run `agentdeckd agent login <agent>` or `agentdeckd agent open <agent>` on the computer, then restart `agentdeckd`.
- **`Unknown ACP agent` error.** Make sure you use the registry ID (for example `pi-acp` instead of `pi`, `claude-acp`, `codex-acp`, `antigravity-acp`, `github-copilot-cli`, `qoder`).
- **`agentdeckd agent logout` says logout is unsupported.** The agent neither implements ACP `logout` nor exposes a derivable terminal command (for example `grok-build` and `qoder`). Sign out using its own CLI or app.
