# AgentDeck

**Your agents, in your pocket.** Run Claude Code, Codex, Cursor or any ACP agent on your own computer, and start, steer and approve it from your phone. End-to-end encrypted, with a free agent built in so you can try it without logging in to anything.

[![AgentDeck Demo](https://img.youtube.com/vi/XVVrMgwf2YA/maxresdefault.jpg)](https://www.youtube.com/watch?v=XVVrMgwf2YA)

<a href="https://apps.apple.com/app/id6821905390"><img alt="Download on the App Store" src="https://toolbox.marketingtools.apple.com/api/v2/badges/download-on-the-app-store/black/en-us" height="40" align="middle"></a>
<a href="https://play.google.com/store/apps/details?id=com.mantou.agentdeck"><img alt="Get it on Google Play" src="https://play.google.com/intl/en_us/badges/static/images/badges/en_badge_web_generic.png" height="60" align="middle"></a>

No Google Play? Download the APK from the [latest release](https://github.com/mantou132/AgentDeck/releases/latest) · iOS public beta on [TestFlight](https://testflight.apple.com/join/RWqpYgwm).

## Get started in a minute

**1. Install the daemon** on the computer where your agents run:

```sh
npm install -g agentdeckd               # Node.js 22+, macOS / Linux / Windows (x64 & arm64)
brew install mantou132/tap/agentdeckd   # or Homebrew
```

**2. Start it:**

```sh
agentdeckd start
```

**3. Scan the QR code** shown on first run (or run `agentdeckd pair` anytime) with the AgentDeck app, then pick an agent. Choose **Free** to start chatting right away; no account or API key required.

## Why AgentDeck

- **One app for every agent.** Claude Code, Codex, Cursor, GitHub Copilot, Google Antigravity, OpenCode, Qwen Code, Kimi Code and other [ACP](https://agentclientprotocol.com) agents. Switch agents, sign in remotely ([guide](docs/agent-login.md)), and adjust session options from your phone.
- **Start sessions from your phone.** The daemon runs in the background and starts with your computer, so you don't need to leave a terminal open or launch agents through a wrapper.
- **Your code stays on your machine.** Everything is end-to-end encrypted: the relay only forwards ciphertext. You can also [self-host the relay][relay].
- **Built for being away from the keyboard.**
  - Get a push notification when a task finishes or needs your approval/input.
  - Approve permission requests and answer questions from your phone.
  - Talk to your agent with push-to-talk voice chat and hear a short spoken summary of each reply.
  - Run unattended scheduled tasks on your computer and get notified when they finish.
- **Review real work, not just chat.**
  - Browse files, Git changes, diffs and history.
  - Use [built-in skills](docs/skills.md) for interactive charts, maps, widgets, HTML previews, and Mini Apps you can save and share, with optional backends on your own Cloudflare account.
  - Watch and interact with a live view of the iOS Simulator, Android emulator or browser tab your agent is driving.
- **Built to keep running.** Drafts survive restarts, and `agentdeckd awake active` keeps your computer awake while agents work, even if your phone disconnects. Automatic sleep resumes one hour after the last task ends or the last remote interaction, whichever comes later.

## Architecture

The phone app and your computer connect through a relay. Messages are end-to-end encrypted between the app and `agentdeckd`, so the relay only forwards ciphertext and cannot read your prompts, replies or agent traffic.

```mermaid
flowchart LR
    subgraph Phone["Your phone"]
        App["AgentDeck app"]
    end

    subgraph Cloud["Relay"]
        Relay["Encrypted message forwarding"]
    end

    subgraph Computer["Your computer"]
        Daemon["agentdeckd<br/>ACP client"]
        Agents["Claude Code · Codex · Cursor<br/>Other ACP agents"]
        Daemon --> Agents
    end

    App <-->|"Ciphertext only"| Relay
    Relay <-->|"Ciphertext only"| Daemon
```

`agentdeckd` connects out to the relay, so you don't need to open ports or set up a VPN. Your phone and computer pair with a secret Pairing ID, which is carried in the QR code, and derive the encryption keys from it.

**Keep the Pairing ID secret.** Anyone who has it can use your agents. Don't include it in screenshots or issue reports. If it leaks, run `agentdeckd reset` to rotate it.

## Guides

- [Session settings](docs/session-settings.md) — choose a model before sending and change settings for one session.
- [Built-in skills & Mini Apps](docs/skills.md) — display cards, workflow skills, and agent compatibility.
- [Agent login & authentication](docs/agent-login.md) — remote sign-in from the app and CLI login/logout.
- [Cloud & headless setup](docs/cloud-setup.md) — running `agentdeckd` on a Linux server or VM.

## Browser extension

An extension for Chrome, Edge and Firefox is also available for chatting with agents in the side panel or DevTools (currently in maintenance mode; new features land in the app first).

---

## More install options

```sh
# Windows (Scoop)
scoop bucket add mantou https://github.com/mantou132/scoop-bucket
scoop install agentdeckd

# From source
cargo install --path crates/daemon
```

To upgrade an npm install, run `agentdeckd stop`, then `npm install -g agentdeckd@latest`, then `agentdeckd start`. Stop the daemon before uninstalling.

## Daemon commands

| Command                              | Description                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `agentdeckd start`                   | Register autostart and start in the background (shows the pairing QR code on first setup)                          |
| `agentdeckd stop`                    | Stop the daemon and remove autostart                                                                               |
| `agentdeckd restart`                 | Restart the background service                                                                                     |
| `agentdeckd pair`                    | Show the pairing QR code and Pairing ID (auto-hides once paired or after timeout)                                  |
| `agentdeckd status`                  | Show service status, PID, and relay URL (hides Pairing ID by default)                                              |
| `agentdeckd doctor`                  | Run read-only diagnostics for config, relay connectivity, and agents                                               |
| `agentdeckd reset`                   | Rotate the Pairing ID and clear local connection state (agents and history are kept)                               |
| `agentdeckd awake [mode]`            | Configure automatic sleep prevention (`always`, `plugged`/`on`, `active`, `never`/`off`) or show status            |
| `agentdeckd browser`                 | Install and configure `browser4agent` so agents can control your browser; args after `--` run `browser4agent` once |
| `agentdeckd extension`               | Open a local setup page, open the browser extension store when it is missing, then pair automatically              |
| `agentdeckd agent list/add/remove`   | Manage custom ACP agents                                                                                           |
| `agentdeckd agent login/logout/open` | Sign in/out of an ACP agent or launch its interactive CLI                                                          |
| `agentdeckd` / `agentdeckd run`      | Run in the foreground                                                                                              |

Run `agentdeckd --help` for flags (`--pairing-id`, `--relay-url`, `--features`, `--agents`) and subcommands. When using a custom relay (`agentdeckd restart --relay-url wss://...`), scan the QR code from `agentdeckd pair` so the app picks up the relay URL (typing the Pairing ID manually uses the default relay).

To call `browser4agent` directly, pass its arguments after `--`, e.g. `agentdeckd browser -- --tool list_tabs`; the daemon reuses an installed copy or downloads one, runs it once, and returns its exit code.

On PowerShell, an unquoted `--` is consumed by Windows PowerShell 5.1, and by PowerShell 7.3+'s default `Windows` mode when `agentdeckd` resolves to a `.cmd` shim (such as an npm global install). Quote the separator (`agentdeckd browser '--' --setup mcp`), use the stop-parsing token (`agentdeckd browser --% -- --setup mcp`), or on PowerShell 7.3+ set `$PSNativeCommandArgumentPassing = 'Standard'`; calling `agentdeckd.exe` directly also works with the default `Windows` mode.

To add an agent from the [ACP registry](https://agentclientprotocol.com/registry) or a custom command:

```sh
agentdeckd agent add amp-acp
agentdeckd agent add omp --name "Oh My Pi" --command omp --arg acp
```

## Troubleshooting

- **Cannot connect:** run `agentdeckd doctor` to check config, data/log paths, and relay connectivity, or `agentdeckd pair` to re-scan the code. Set `RUST_LOG=debug` for more detailed logs.
- **`method unknown` error:** check `agentdeckd --version` and update both the app and daemon to the latest release.
- **Still stuck:** run `agentdeckd reset`, then tap **Reset App** in the app's Settings and scan the code again.
- **Agent login expired:** sign in again from the app, or run `agentdeckd agent login <agent>` on the computer. See [Agent login and authentication](docs/agent-login.md).

## Privacy

Push notifications (iOS and Android, for task completion and input requests) are sent through a forwarder (`api.xianqiao.wang/agentdeck/push`) to Firebase Cloud Messaging. The payload contains only the host key, agent and session IDs, never prompts or replies. See [PRIVACY_POLICY.md](PRIVACY_POLICY.md) for details.

## For teams

We're exploring a team edition with a self-hosted relay, SSO, audit logs and device management. If your team is interested, email [contact@xianqiao.wang](mailto:contact@xianqiao.wang) and tell us which agents you use and what your security review requires.

## License

[MIT](LICENSE)

[relay]: https://github.com/mantou132/relay
