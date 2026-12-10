# AgentDeck Browser Extension

Side-panel and DevTools browser extension for [AgentDeck](https://agentdeck.xianqiao.wang) (Chrome, Edge, Firefox). Connects to your local or remote `agentdeckd` daemon over Relay with end-to-end encryption.

## Install & Pair

- **Automatic (recommended)**: run `agentdeckd extension` in your terminal. It opens a local setup page and, when the extension is missing, the store for your browser; pairing finishes automatically once the extension is installed.
- **Store link**: [agentdeck.xianqiao.wang/extension](https://agentdeck.xianqiao.wang/extension) (redirects to Chrome Web Store, Edge Add-ons, or Firefox Add-ons), then paste your Pairing ID from `agentdeckd status` in the extension settings.

## Development

Built with [Extension.js](https://extension.js.org/), Gem, and Tailwind CSS, sharing protocol and UI modules with `packages/agentdeck`.

```bash
# From the repository root
pnpm install

# Start in development mode (opens a browser with the extension loaded)
pnpm --dir packages/extension dev

# Build for Chrome (default) or Firefox
pnpm --dir packages/extension build
pnpm --dir packages/extension exec extension build --browser=firefox

# Run unit tests
pnpm --dir packages/extension test
```

See [CLAUDE.md](./CLAUDE.md) for architecture details.
