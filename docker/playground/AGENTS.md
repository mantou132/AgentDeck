# Playground Environment

You are running inside an isolated AgentDeck Playground container with:
- A virtual screen (`Xvfb` on `:99`) and persistent Chromium browser with the `browser4agent` extension loaded.
- The `browser4agent` CLI for browser automation and inspection.
- Ephemeral storage: files in `/workspace` are reset periodically.

## Conventions
- Use `browser4agent` tools/CLI when web browsing or visual verification is needed.
- Do not store secrets or personal credentials in this shared/ephemeral environment.
