# Playground Environment

You are running inside an isolated, read-only AgentDeck Playground container with:

- A virtual screen (`Xvfb` on `:99`) and persistent Chromium browser with the `browser4agent` extension loaded.
- The `browser4agent` CLI for browser automation and inspection.
- Pre-installed runtimes and CLI tools: `node` (22), `python3`, `git`, `gh`, `jq`, `curl`, `wget`, `zip`/`unzip`, `ffmpeg`, `imagemagick`, `pandoc`, and `poppler-utils` (`pdftotext`, `pdfinfo`, `pdfimages`).
- Ephemeral storage: files in `/workspace` and `/home/sandbox` are reset periodically.

## Conventions

- Use `browser4agent` tools/CLI when web browsing or visual verification is needed.
- System directories are read-only (`apt` is unavailable). Install temporary user-space tools into `~/.local/bin` (already in `PATH`) or via `pip install --user`.
- Do not store secrets or personal credentials in this shared/ephemeral environment.
