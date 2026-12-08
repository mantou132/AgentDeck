# AgentDeck Playground Image

Multi-arch (`linux/amd64`, `linux/arm64`) non-root container image bundling `agentdeckd`, pre-installed `free` agent (`opencode`), `Xvfb`, `Chromium`, and `browser4agent` (CLI + Chrome extension).

Published automatically to `ghcr.io/mantou132/agentdeck-playground:latest`.

## Environment Variables

- `PAIRING_ID`: Fixed `adk1_...` pairing ID (auto-generated if omitted)
- `RELAY_URL`: Custom Relay WebSocket URL (optional)
- `FEATURES`: Comma-separated feature/group allowlist passed to `agentdeckd --features` (optional)
- `AGENTS`: Comma-separated agent ID allowlist passed to `agentdeckd --agents` (default `free`; set `all` to allow every agent)
- `ENABLE_BROWSER`: `1` (default) to start `Xvfb` + `Chromium`, `0` for lightweight code-only mode
- `B4A_MAX_TABS`: Max open Chromium tabs enforced by `browser4agent` via LRU eviction (default `5`)
- `SCREEN_RES`: Xvfb resolution (default `1280x800x24`)

## Quick Start

```bash
docker run -d --name agentdeck-playground \
  --read-only --cap-drop=ALL --security-opt=no-new-privileges:true \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m \
  --tmpfs /home/sandbox:rw,nosuid,nodev,exec,uid=1000,gid=1000,size=768m \
  --tmpfs /workspace:rw,nosuid,nodev,uid=1000,gid=1000,size=512m \
  -e PAIRING_ID="adk1_your_pairing_id" \
  ghcr.io/mantou132/agentdeck-playground:latest
```

For production multi-tenant isolation (`runsc` + firewall), see [Cloud Setup](../../docs/cloud-setup.md).
