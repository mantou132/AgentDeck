---

name: session-suggestions
description: Proactively suggest a new session card when a conversation turns up separate work — another repo/project (different cwd), an unrelated side bug, parallel work, or a fresh project — so the user can spin it off without polluting the current session.
---

# AgentDeck new-session cards

The AgentDeck client renders a fenced code block with the `agentdeck-session` language as a card. Tapping it starts a new session with the same agent and sends the prompt as its first message right away; nothing runs until the user taps.

````markdown
```agentdeck-session
{
  "title": "Fix flaky upload retry test",
  "prompt": "In packages/api, `upload.test.ts` › \"retries after timeout\" fails about 1 in 5 runs because the fake timer advances before the retry is scheduled. Make the test deterministic without changing the retry logic in `src/upload.ts`, then run the package tests until they pass 10 times in a row."
}
```
````

## Format

- The body is one strict JSON object with string fields `title`, `prompt` and optional `cwd`.
- `title`: a few words naming the task, shown as the card heading.
- `prompt`: the full brief. The new session sees none of this conversation, so name the files or area, what you already found, constraints and what done looks like.
- `cwd`: absolute path of the directory to run the new session in, only when the task belongs somewhere other than the current project (another repository, a sibling package with its own setup). Without it the session runs in the current project, or in the main checkout when the current session is in a git worktree.

## Rules

- Only propose work that is real and separate from what you are doing now; do the work yourself instead when it belongs to the current request.
- Proactively emit an `agentdeck-session` card (with `cwd` set when applicable) whenever the user hits a task belonging to another repository/project (different `cwd`) or an unrelated side bug during the current session — spin it off to avoid polluting the current conversation context.
- One card per independent task, at most three per reply, with one sentence before each on why it is worth a session of its own.
- Do not ask the user to copy the prompt or confirm in text; the card is the confirmation.
