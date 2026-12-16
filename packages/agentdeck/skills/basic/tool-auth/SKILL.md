---

name: tool-auth
description: Let the user remotely sign in or grant OAuth scopes from their phone when a CLI, plugin, or MCP server fails due to missing/expired auth or insufficient scopes (e.g. gh, gcloud, az, aws, npm).
---

# AgentDeck remote tool authorization

The AgentDeck client renders a fenced code block with the `agentdeck-auth` language as an authorization card showing the exact command to run. Nothing runs until the user taps the card. When tapped, `agentdeckd` executes the command with a browser interceptor, routes Device Codes and non-localhost URLs to the phone browser, routes localhost OAuth callbacks through `browser4agent` live-screen (falling back to a copyable CLI command if unavailable), and automatically sends a continuation message to this session once authorization succeeds.

````markdown
```agentdeck-auth
{
  "title": "Refresh GitHub CLI scopes",
  "command": ["gh", "auth", "refresh", "-h", "github.com", "-s", "workflow"]
}
```
````

## Format

- The body is one strict JSON object: no comments, trailing commas, or JavaScript.
- `title` (required): short label describing the authorization or scope upgrade.
- `command` (required): non-empty string array (`argv`, executed directly without a shell).
- `cwd` (optional): absolute path to an existing working directory if the command depends on it.
- `resume` (optional): custom message automatically sent back to this session after authorization succeeds (defaults to `"Authorization completed. Continue with the previous task."`).

## Rules

- Only emit an `agentdeck-auth` card when the tool supports non-interactive web or device-code login/refresh (stdin is closed, no TTY prompts).
- Prefer explicit non-interactive flags when available (for example, `gh auth refresh -h github.com -s <scope>`, `az login --use-device-code`, `npm login --auth-type=web`).
- Never use `sudo`, interactive TTY prompts, or commands that require typing passwords/API keys on stdin. If a tool cannot be authorized remotely, output the command in a normal code block for the user to run on their computer instead.
- One card per authorization step, with one short sentence before it explaining why authorization is needed.
