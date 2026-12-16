# Cloud Deployment and Environment Isolation Guide

This guide provides setup and configuration recipes for running **AgentDeck Daemon (`agentdeckd`)** and persistent headless browsers (**Chromium + browser4agent**) on remote Linux cloud servers.

---

## Deployment Scenarios Matrix

Choose the setup that best matches your target environment:

| Scenario                                                           | Target Audience                                                                               | Isolation Level                                             | Complexity          | Key Highlights                                                                                                                           |
| :----------------------------------------------------------------- | :-------------------------------------------------------------------------------------------- | :---------------------------------------------------------- | :------------------ | :--------------------------------------------------------------------------------------------------------------------------------------- |
| **Scenario 1: Bare-Metal VPS (Direct Host)**                       | Individual developer running on a dedicated cloud VPS (Hetzner, DigitalOcean, etc.)           | Host-level (Single tenant)                                  | ⭐ (Minimal)        | Zero virtualization overhead; managed directly via systemd and native CLI.                                                               |
| **Scenario 2: Single-User Docker Container**                       | Individual developer who prefers a clean, containerized setup without polluting host packages | Container-level (Standard Docker)                           | ⭐⭐ (Moderate)     | Clean reproducibility; all development runtimes and browser pre-packaged in one image.                                                   |
| **Scenario 3: Multi-Tenant Secure Sandbox & On-Demand Playground** | Teams, SaaS workspaces, or public on-demand demo playgrounds                                  | **Micro-sandbox (gVisor `runsc` + network/disk isolation)** | ⭐⭐⭐ (Production) | User-space kernel isolation; host/sibling/LAN firewall; read-only rootfs & disk/cgroup quotas; on-demand TTL cleanup or 10ms pause/wake. |

---

## Scenario 1: Bare-Metal VPS (Direct Host)

Recommended for personal users who own a dedicated Linux VPS and want their agent and browser running 24/7.

### 1. Install and Start `agentdeckd`

```bash
# 1. Install agentdeckd globally
npm install -g agentdeckd
# Or download the prebuilt binary from GitHub Releases to /usr/local/bin

# 2. Enable systemd user session persistence (Linger)
# Crucial: Ensures background processes stay alive after SSH disconnects and auto-start on boot
sudo loginctl enable-linger $USER

# 3. Register autostart service and start immediately
agentdeckd start

# 4. Display the Pairing QR code
agentdeckd pair
```
Scan the terminal pairing QR code with your mobile AgentDeck app to complete pairing.

### 2. Install Headless Chromium and Xvfb Virtual Framebuffer

```bash
sudo apt-get update && sudo apt-get install -y \
    xvfb chromium-browser fonts-noto-cjk fonts-wqy-zenhei curl unzip
```
> **Note**: Installing CJK fonts prevents square-box glyph fallback when rendering Asian characters in screenshots and live stream.

### 3. Install and Configure `browser4agent` (b4a)

```bash
# Install CLI / Native Host (x86_64; use aarch64-unknown-linux-gnu for arm64)
sudo curl -fsSL https://github.com/mantou132/browser4agent/releases/latest/download/browser4agent-x86_64-unknown-linux-gnu.tar.gz | sudo tar -xz -C /usr/local/bin/
sudo chmod +x /usr/local/bin/browser4agent
browser4agent --setup skills

# Download and unpack the browser extension
mkdir -p ~/.config/browser4agent-ext
curl -fsSL https://github.com/mantou132/browser4agent/releases/latest/download/extension-chrome.zip -o /tmp/ext.zip
unzip /tmp/ext.zip -d ~/.config/browser4agent-ext && rm /tmp/ext.zip
```

### 4. Create Background Browser Service (`agentdeck-browser.service`)

Create `/etc/systemd/system/agentdeck-browser.service`:

```ini
[Unit]
Description=Persistent Headless Chromium under Xvfb
After=network.target

[Service]
Type=simple
User=ubuntu
Environment="DISPLAY=:99"
ExecStart=/usr/bin/xvfb-run -n 99 --server-args="-screen 0 1920x1080x24" \
    chromium-browser \
    --no-sandbox \
    --disable-gpu \
    --remote-debugging-port=9222 \
    --user-data-dir=/home/ubuntu/.chrome-user-data \
    --load-extension=/home/ubuntu/.config/browser4agent-ext \
    --no-first-run \
    --no-default-browser-check \
    about:blank
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```
Enable and start the service:

```bash
sudo systemctl enable --now agentdeck-browser.service
```

---

## Scenario 2: Single-User Docker Container

We publish a multi-arch (`amd64` / `arm64`) non-root image bundling `agentdeckd`, `Xvfb`, `Chromium`, `browser4agent`, Node.js 22, Python 3, and CJK fonts:

- **Image**: `ghcr.io/mantou132/agentdeck-playground:latest`
- **Source**: [`docker/playground/Dockerfile`](https://github.com/mantou132/AgentDeck/blob/main/docker/playground/Dockerfile) and [`docker/playground/entrypoint.sh`](https://github.com/mantou132/AgentDeck/blob/main/docker/playground/entrypoint.sh)

```bash
# Run interactively on first start to scan the pairing QR code
docker run -it --name my-agentdeck \
  -v ~/my-workspace:/workspace \
  -v ~/my-agentdeck-home:/home/sandbox \
  ghcr.io/mantou132/agentdeck-playground:latest

# Set -e ENABLE_BROWSER=0 if you only need code agents without Chromium.
# Once paired, detach with Ctrl+P, Ctrl+Q or restart with `docker start my-agentdeck`.
```

To build from source instead, run `docker build -t agentdeck-playground:local docker/playground`.

---

## Scenario 3: Multi-Tenant Secure Sandbox & On-Demand Playground

When hosting environments for multiple independent users or a public on-demand playground on a shared host, AI agents execute arbitrary shell commands and untrusted code. **Never use standard `runc` Docker or default Docker networking for untrusted tenants.**

The isolation goal is: **a compromised container must not be able to escape to the host, reach host/LAN/cloud-metadata services, talk to sibling containers, or exhaust host CPU/RAM/disk/bandwidth.**

This architecture combines:

- **gVisor (`runsc`)** user-space kernel (intercepts syscalls to prevent host kernel exploits)
- **Isolated Docker bridge (`enable_icc=false`) + `INPUT` / `DOCKER-USER` firewall** (blocks host, sibling containers, LAN, and cloud metadata)
- **Read-only rootfs + disk/log/cgroup quotas** (prevents disk-fill and fork-bomb DoS)
- **Non-root + zero capabilities** (defense in depth)
- **Coordinator with concurrency caps & TTL reaper** (safe on-demand creation and cleanup)

```mermaid
flowchart TD
    subgraph Host["Bare-Metal / Cloud Host (Ubuntu / Debian)"]
        subgraph Scheduler["Host Lifecycle Coordinator"]
            Ctrl["Create / Rate-Limit / Pause / TTL Reaper"]
        end
        FW["Isolated Bridge (br-tenants, ICC off) + INPUT/DOCKER-USER Firewall"]
        subgraph Sandbox1["Tenant 1 Sandbox (gVisor runsc, non-root, RO rootfs)"]
            D1["agentdeckd"]
            B1["Chromium + b4a (optional)"]
            V1[("Bounded /workspace & $HOME")]
        end
        subgraph Sandbox2["Tenant 2 Sandbox (gVisor runsc, non-root, RO rootfs)"]
            D2["agentdeckd"]
            B2["Chromium + b4a (optional)"]
            V2[("Bounded /workspace & $HOME")]
        end
        D1 --> FW
        D2 --> FW
    end

    Relay["AgentDeck Relay Server"]
    Phone1["User 1 Mobile App"]
    Phone2["User 2 Mobile App"]

    Phone1 <-->|E2EE| Relay
    Phone2 <-->|E2EE| Relay
    FW -->|Public Internet Only| Relay
    Relay -.->|Wake-up / lifecycle trigger| Ctrl
```

> **Deployment tip**: Whenever possible, host untrusted public sandboxes on a dedicated VPS/IP separate from your production Relay or internal services so outbound IP reputation and bandwidth are isolated too.

### 1. One-Time Host Hardening (`runsc` + Network Firewall)

`runsc` isolates the kernel (using `systrap`, which works on standard cloud VPS instances without nested virtualization), **but it does not isolate networking**. Without explicit firewall rules, a container can still connect to the host via the Docker bridge gateway, hit host services on the host's public IP, scan sibling containers, or reach cloud metadata (`169.254.169.254`).

Prepare the host once:

1. **Install gVisor (`runsc`)**: download `gvisor.tar.zstd` from `https://storage.googleapis.com/gvisor/releases/release/latest/$(uname -m)/` into `/usr/local/bin` (or install via gVisor's APT repo), then run `sudo runsc install && sudo systemctl restart docker`.
2. **Create an isolated bridge network** with inter-container communication disabled:

   ```bash
   docker network create --driver bridge --subnet 172.30.0.0/16 --gateway 172.30.0.1 \
     -o com.docker.network.bridge.name=br-tenants \
     -o com.docker.network.bridge.enable_icc=false \
     tenant-net
   ```
3. **Add `INPUT` and `DOCKER-USER` firewall rules** on `br-tenants`:
   - Drop all `INPUT` traffic from `br-tenants` to the host. Mount a read-only `resolv.conf` (`nameserver 1.1.1.1`) into `/etc/resolv.conf` so containers bypass Docker's embedded `127.0.0.11` resolver on custom bridges. If your Relay shares the host's public IP, explicitly allow only TCP `443` to that IP.
   - In `DOCKER-USER`, block private/LAN/sibling/metadata CIDRs (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, `127.0.0.0/8`, host public IP), common abuse ports (`25, 465, 587, 3333, 4444, 14444`), and cap concurrent outbound connections per container IP.

> **IPv6 & Persistence**:
> - Keep IPv6 disabled on `tenant-net` (default), or mirror the same drops in `ip6tables`.
> - Persist firewall rules across reboots (`iptables-persistent` on Debian/Ubuntu, or re-apply via `@reboot` / systemd unit).
> - For stricter anti-abuse on public playgrounds, also add egress bandwidth shaping with `tc` on `br-tenants`.

### 2. Disk Quotas & Storage Isolation

A plain `-v /data/tenants/user:/workspace` bind mount has **no capacity limit** — one `fallocate` command or runaway log loop inside a container can fill the host disk and crash the host and all sibling containers.

Always enforce three layers:

1. **Immutable root filesystem**: pass `--read-only` to `docker run`.
2. **Bounded container logs**: pass `--log-opt max-size=10m --log-opt max-file=3`.
3. **Bounded writable mounts**:
   - **Recommended for both multi-tenant workspaces and browser-enabled playgrounds**: use either an XFS filesystem with `pquota` (`xfs_quota`), or a fixed-size sparse `ext4` loopback image per tenant (keep only `/tmp` on `tmpfs`). This gives gigabytes of isolated disk without consuming container/host RAM:

     ```bash
     # Example: create a 4GB hard-capped ext4 volume for one tenant / playground
     USER_DIR="/data/tenants/${USER_ID}"
     mkdir -p "${USER_DIR}/mnt"
     truncate -s 4G "${USER_DIR}/disk.img"
     mkfs.ext4 -q "${USER_DIR}/disk.img"
     sudo mount -o loop,nodev,nosuid "${USER_DIR}/disk.img" "${USER_DIR}/mnt"
     mkdir -p "${USER_DIR}/mnt/home" "${USER_DIR}/mnt/workspace"
     sudo chown -R 1000:1000 "${USER_DIR}/mnt"
     ```

     > **Important**: `agentdeckd` stores its config, logs, skills, and downloaded agent binaries (such as `opencode` for the built-in `free` agent) under `$HOME/.local/share/agentdeck`. Keep `exec` enabled on `/home/sandbox` (do not add `noexec`) so managed agents can run.
   - **RAM-only `tmpfs` (lightweight, short-lived code-only demos only)**: mounting `/workspace` and `/home/sandbox` as `--tmpfs` avoids touching host disk, but every file (including Chromium profiles and agent binaries) counts against container RAM and Swap — avoid it on memory-constrained hosts or when `ENABLE_BROWSER=1`.
   - Optional IO throttling: add `--device-write-bps /dev/sda:20mb` (adjust device name) if running heavy disk workloads.

### 3. Hardened Tenant Launch Templates

#### Option A: Ephemeral Playground / On-Demand Sandbox

Run `ghcr.io/mantou132/agentdeck-playground:latest` with `--runtime=runsc`, `--network=tenant-net`, read-only rootfs, and size-limited `tmpfs` mounts (nothing touches host disk; recreating the container wipes all state):

```bash
docker run -d \
  --name agentdeck-playground \
  --runtime=runsc \
  --network=tenant-net \
  --dns=1.1.1.1 --dns=8.8.8.8 \
  --restart=unless-stopped \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  --user 1000:1000 \
  --cpus="2.0" \
  --memory="4g" \
  --memory-swap="4g" \
  --pids-limit=1024 \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m \
  --tmpfs /home/sandbox:rw,nosuid,nodev,exec,uid=1000,gid=1000,size=768m \
  --tmpfs /workspace:rw,nosuid,nodev,uid=1000,gid=1000,size=512m \
  -e ENABLE_BROWSER=1 \
  -e PAIRING_ID="adk1_your_pairing_id" \
  ghcr.io/mantou132/agentdeck-playground:latest
```

Set `ENABLE_BROWSER=0` and lower `--memory=1536m` / `--pids-limit=256` for lightweight code-only sandboxes. See [`docker/playground/README.md`](https://github.com/mantou132/AgentDeck/blob/main/docker/playground/README.md) for all environment variables.

#### Option B: Persistent Multi-Tenant Workspace

Mount the tenant's quota-enforced volume (from Step 2) containing `workspace/` and `home/`:

```bash
USER_ID="user_1001"
PAIRING_ID="adk1_xxxxxxxx"
USER_MNT="/data/tenants/${USER_ID}/mnt"

mkdir -p "${USER_MNT}/workspace" "${USER_MNT}/home"

docker run -d \
  --name "tenant-${USER_ID}" \
  --runtime=runsc \
  --network=tenant-net \
  --dns=1.1.1.1 --dns=8.8.8.8 \
  --restart=unless-stopped \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  --user 1000:1000 \
  --cpus="2.0" \
  --memory="4g" \
  --memory-swap="4g" \
  --pids-limit=1024 \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m \
  -v "${USER_MNT}/workspace:/workspace" \
  -v "${USER_MNT}/home:/home/sandbox" \
  -e ENABLE_BROWSER=1 \
  -e PAIRING_ID="${PAIRING_ID}" \
  ghcr.io/mantou132/agentdeck-playground:latest
```

> **Security Note**: `agentdeckd` maintains an outbound persistent WebSocket connection to the Relay. **Never expose or map host ingress ports (`-p`)**, and never mount `/var/run/docker.sock` or host directories into tenant containers.

### 4. Lifecycle, Anti-Abuse & Public Playground Rules

#### 4.1 Trust Model & Isolation Boundaries

- **One Pairing ID = one shared host**: All devices connected to the same Pairing ID share the same filesystem and all sessions.
- **Never expose a review/private container publicly**: Keep App Store / Google Play review environments on their own private container and Pairing ID so public users cannot alter sample workspaces or leave unwanted content.
- **Never put owner API keys into public sandboxes**: Use the built-in `free` agent, or route model calls through a host/external proxy that issues short-lived, rate-limited per-sandbox tokens.

#### 4.2 On-Demand Coordinator Requirements (Public Playground)

A lightweight HTTP coordinator sitting in front of `docker run` should enforce:

1. **Per-user ephemeral container**: Generate a fresh `adk1_` Pairing ID on request and return its QR code / `agentdeck://connect?pairingId=...` deep link (avoid sharing one container across strangers unless explicitly labeled as a shared public board that resets on a cron schedule).
2. **Global concurrency cap**: Reject new requests once active `sandbox-*` containers reach your RAM ceiling (e.g. `(host_ram_gb - 2) / per_sandbox_ram_gb`).
3. **Entry rate limiting**: Apply per-IP rate limits and a lightweight bot challenge (e.g. Cloudflare Turnstile) before spawning a container.
4. **Hard TTL reaper**: Run a periodic cleanup loop (every 1–5 min) that inspects container labels/creation time and executes `docker rm -f` once a sandbox exceeds its idle limit (e.g. 20 min) or hard max lifetime (e.g. 60 min).

#### 4.3 Idle Suspension & Wake-Up (Persistent SaaS Tenants)

For persistent paid/team tenants rather than ephemeral demos:

1. **Idle Freeze (10ms pause via cgroups)**:
   When an instance has been idle for 30 minutes without RPC traffic:

   ```bash
   docker pause tenant-user_1001
   ```

   CPU usage immediately drops to 0%, preserving all memory state.
2. **Instant Message Wake-Up (5–10ms unpause)**:
   When the Relay server receives a new request from the user's phone for an inactive host, it triggers the host coordinator:

   ```bash
   docker unpause tenant-user_1001
   ```

   `agentdeckd` instantly reconnects to Relay, providing an imperceptible wake-up experience on mobile.
3. **Deep Cold Storage (Memory Reclamation)**:
   For containers paused for over 6 hours, run `docker stop` to release physical RAM; cold restart via `docker start` takes under 2 seconds.

---

## Universal Agent & Browser Workflows

Regardless of which scenario you deploy, the interaction experience on your mobile phone is uniform:

### 1. Headless Web Login via QR Code

- When an agent navigates to a login-protected site, the QR code renders in the headless Chromium memory buffer;
- The agent invokes `browser4agent --tool screenshot_tab` and outputs a Markdown image:

  ```markdown
  Please scan this QR code on your phone to log in:
  ![Login QR Code](/tmp/login-qr.png)
  ```
- The user long-presses or scans the image directly on mobile;
- Session cookies and storage persist permanently in the mounted Chrome profile.

### 2. Live Screen Streaming to Mobile

The agent outputs a screen block to stream real-time browser views to the phone:

````markdown
```agentdeck-screen
browser:<tabId>
```
````
The mobile app renders a screen card. Tapping it opens **Live View**, where `agentdeckd` streams JPEG frames captured from local `http://127.0.0.1:39271/mcp` over Relay ephemeral frames.

### 3. Workspace Instructions

Place an `AGENTS.md` file in the root of your workspace to instruct agents on browser usage — see [`docker/playground/AGENTS.md`](https://github.com/mantou132/AgentDeck/blob/main/docker/playground/AGENTS.md) for the default template bundled in the playground image.
