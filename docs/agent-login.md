# Agent Login and Authentication

Agents keep their own credentials: Claude Code, Codex, Cursor and the rest sign in with their vendor account or an API key. AgentDeck never stores those credentials. It asks the agent which sign-in methods it supports, then drives the one you pick, either on this computer or from the app.

## Sign in from the app

When an agent needs authentication, the app shows a sign-in card instead of a generic error. That happens while listing sessions, creating one, loading an existing session, forking, or when a background run is rejected.

- Only one sign-in per agent runs at a time, and you can cancel it.
- When the agent offers several methods, the app lets you choose first.
- After a successful sign-in the daemon restarts that agent, so the new credentials apply to the next session without restarting the daemon.

How each method behaves:

| Method | What the app shows |
| --- | --- |
| API key | A password field. The key travels through the encrypted relay and is passed to the agent only for authentication. |
| Device code | The verification URL and the code, with buttons to copy them or open the URL. |
| Browser URL | A button that opens the sign-in page in your phone's browser. |
| Local browser callback | The sign-in page opens on the computer through `browser4agent`; the app can show and interact with that browser tab while you complete sign-in, and the tab closes once the callback is captured. |
| CLI command | `agentdeckd login <agent>` for you to run on the computer, when nothing can be automated safely. |

The live browser view requires [`browser4agent`](https://github.com/mantou132/browser4agent) to be installed, configured, and reachable from the daemon host. Get the [latest release](https://github.com/mantou132/browser4agent/releases/latest); see the [cloud setup guide](cloud-setup.md#3-install-and-configure-browser4agent-b4a) for a Linux example. It shares the sign-in browser tab, not the host's entire desktop. Device-code and non-localhost sign-in links can instead be opened in the phone's browser.

Legacy plaintext Pairing IDs still send this traffic unencrypted, so API keys are only protected on encrypted `adk1_` pairings.

## Sign in on the computer

Every sign-in method is also available from the CLI:

```sh
agentdeckd login claude-acp                 # pick the agent's default method
agentdeckd login opencode --method opencode-login
agentdeckd logout cursor
agentdeckd open claude-acp --version        # launch the agent's interactive CLI
```

`login` and `open` use the daemon's managed binary or package, not whatever is on your `PATH`, so the version you sign in to is the version the app runs. Launcher prefixes such as `npx -y <pkg>`, `uvx <pkg>` and `cmd /D /C <script>` are preserved.

- `login` prefers the ACP `authMethods` the agent advertises. A terminal method is executed with the managed binary, its arguments appended to the agent's full launch command (for example `kimi-code acp --login`); an API-key method prompts on the terminal.- If the agent advertises none, `login` falls back to its interactive CLI. Cursor automatically gets a `login` subcommand; other agents are opened as-is so you can finish signing in by hand.
- `logout` uses the ACP `logout` request when advertised. Otherwise it derives a command from the terminal login arguments (`login` becomes `logout`), and only Cursor gets a blind `logout` subcommand.
- `open` strips the ACP arguments and launches the interactive CLI. ACP-only adapters that do not bundle one report an error and point you to `login`.

The built-in `free` agent does not require sign-in.

## Special cases

Two agents need handling beyond the generic rules:

- **Cursor** advertises no `authMethods`. `agentdeckd login cursor` still runs `<binary> login`, because its CLI is known to accept it. Other agents without `authMethods` are never given a guessed subcommand.
- **Claude** (`claude-acp`) bundles the Claude Code CLI behind `--cli`. `agentdeckd open claude-acp` adds that flag, and its login arguments (`--cli auth login --claudeai`) are turned into `--cli auth logout`.

## Troubleshooting

- **The agent says its login expired.** Sign in again from the app, or run `agentdeckd login <agent>` on the computer. Being signed in to a vendor's desktop app does not always mean the CLI is signed in.
- **Sign-in finishes but sessions still fail.** Check the daemon logs. Some agents only refresh credentials for newly started processes; a daemon restart clears any leftover state.
- **No sign-in card appears.** The agent may not report `authMethod` support. Run `agentdeckd login <agent>` on the computer, then retry in the app.
- **`agentdeckd logout` says logout is unsupported.** The agent neither implements ACP `logout` nor exposes a derivable terminal command. Sign out with its own CLI or app.
