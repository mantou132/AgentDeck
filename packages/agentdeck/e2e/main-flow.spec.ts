import { expect, test } from '@playwright/test';
import {
  backToList,
  connectToHost,
  createPendingSession,
  expectConnected,
  pairingId,
  sessionIdOf,
  sessionRow,
} from './helpers';

type RegisteredTool = {
  name: string;
  inputSchema: { properties?: Record<string, unknown> };
  annotations?: { consequentialHint?: boolean; untrustedContentHint?: boolean };
  execute(input: object, context: { signal: AbortSignal }): unknown;
};

declare global {
  interface Window {
    __nativeAgentTools: Map<string, RegisteredTool>;
  }
}

test('connect, create a session, chat, reload and delete', async ({ page }) => {
  // Capture the callbacks registered by the actual Gem decorator even on a Chromium build without WebMCP.
  await page.addInitScript(() => {
    const tools = new Map<string, RegisteredTool>();
    window.__nativeAgentTools = tools;
    Object.defineProperty(document, 'modelContext', {
      value: {
        registerTool(tool: RegisteredTool, { signal }: { signal: AbortSignal }) {
          tools.set(tool.name, tool);
          signal.addEventListener('abort', () => {
            if (tools.get(tool.name) === tool) tools.delete(tool.name);
          });
        },
      },
    });
  });
  // The reply must be the token alone, so the prompt (which also contains it) never matches.
  const token = `ADK_E2E_${Date.now().toString(36).toUpperCase()}`;
  const reply = page.getByText(new RegExp(`^\\W*${token}\\W*$`));
  let sessionId = '';

  await test.step(pairingId ? 'pair with the host' : 'connect to playground', async () => {
    await connectToHost(page);
    await expect.poll(() => page.evaluate(() => window.__nativeAgentTools.size)).toBe(pairingId ? 6 : 0);
  });

  try {
    await test.step('create a pending session', async () => {
      await createPendingSession(page);
    });

    await test.step('first prompt creates the remote session and streams a reply', async () => {
      const prompt = `Reply with exactly ${token} and nothing else. Do not use any tools.`;
      if (pairingId) {
        const id = await sessionIdOf(page);
        await expect
          .poll(() =>
            page.evaluate(
              (session_id) =>
                window.__nativeAgentTools
                  .get('read_session')
                  ?.execute({ session_id }, { signal: new AbortController().signal }),
              id,
            ),
          )
          .toMatchObject({ session_id: id, ready: true, inputAvailable: true });
        const tool = await page.evaluate(() => {
          const send = window.__nativeAgentTools.get('send_prompt');
          if (!send) throw new Error('send_prompt not registered');
          const wait = window.__nativeAgentTools.get('wait_for_session');
          if (!wait) throw new Error('wait_for_session not registered');
          return { schema: send.inputSchema, annotations: send.annotations, waitSchema: wait.inputSchema };
        });
        expect(Object.keys(tool.schema.properties ?? {}).sort()).toEqual(['prompt', 'session_id', 'steer']);
        expect(Object.keys(tool.waitSchema.properties ?? {}).sort()).toEqual(['session_id', 'wait_seconds']);
        expect(tool.annotations?.consequentialHint).toBe(true);
        const submit = () =>
          page.evaluate(
            ({ session_id, prompt }) =>
              window.__nativeAgentTools
                .get('send_prompt')
                ?.execute({ session_id, prompt }, { signal: new AbortController().signal }),
            { session_id: id, prompt },
          );
        const composer = page.getByLabel('Send message');
        await composer.fill('Keep my draft');
        expect(await submit()).toMatchObject({ error: expect.any(String) });
        await expect(composer).toHaveValue('Keep my draft');
        await composer.fill('');
        const result = await submit();
        expect(result).toMatchObject({ accepted: true, steer: false });
      } else {
        await page.getByLabel('Send message').fill(prompt);
        await page.getByRole('button', { name: 'Send', exact: true }).click();
      }
      await expect.poll(() => sessionIdOf(page), { timeout: 60_000 }).not.toMatch(/^pending-/);
      sessionId = await sessionIdOf(page);
      await expect(reply).toBeVisible({ timeout: 3 * 60_000 });
      await expect(page.getByRole('button', { name: 'Stop generation' })).toBeHidden({ timeout: 60_000 });
    });

    await test.step('reopen from the list replays history', async () => {
      await backToList(page);
      await sessionRow(page, sessionId).locator('button:not([slot])').tap();
      await expect(reply).toBeVisible({ timeout: 60_000 });
      await backToList(page);
    });

    await test.step('reload keeps the pairing and reconnects', async () => {
      await page.reload();
      await expectConnected(page);
      await sessionRow(page, sessionId).locator('button:not([slot])').tap();
      await expect(reply).toBeVisible({ timeout: 60_000 });
      await backToList(page);
    });
  } finally {
    // Leave the shared host as it was.
    if (sessionId) {
      await test.step('delete the session', async () => {
        const row = sessionRow(page, sessionId);
        // The action stays hidden until swiped; clicking it directly is enough here.
        await row.locator('[slot=danger]').dispatchEvent('click');
        await expect(row).toHaveCount(0);
      });
    }
  }
});
