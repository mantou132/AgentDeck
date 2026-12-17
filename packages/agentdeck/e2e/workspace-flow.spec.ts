import { expect, test } from '@playwright/test';
import { backToList, connectToHost, createPendingSession, expectConnected, pairingId, sessionIdOf } from './helpers';

test('connect, persist across reload, connection picker, and settings history', async ({ page }) => {
  await test.step(pairingId ? 'pair with the host' : 'connect to playground', async () => {
    await connectToHost(page);
    if (!pairingId) {
      await expect(page.getByText('Shared playground — no private data')).toBeVisible();
    }
  });

  await test.step('reload keeps the connection and reconnects', async () => {
    await page.reload();
    await expectConnected(page);
  });

  await test.step('connection picker lists current host and agent', async () => {
    await page.getByRole('button', { name: 'Switch host or agent' }).click();
    const picker = page.locator('deck-connection-picker');
    await expect(picker.getByText('Host', { exact: true })).toBeVisible();
    await expect(picker.getByText('Agent', { exact: true })).toBeVisible();
    // Dismiss sheet by pressing Escape.
    await page.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);
  });

  await test.step('settings page shows recent pairing and reset action', async () => {
    await page.getByRole('button', { name: 'Open settings' }).click();
    await expect(page.getByText('Recent', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reset App' })).toBeVisible();
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('deck-settings-page')).toHaveCount(0);
  });
});

test('pending session: cwd picker, draft & attachment persistence, new session here, and changes page', async ({
  page,
}) => {
  await connectToHost(page);

  const draftText = `E2E draft ${Date.now().toString(36)}`;
  const attachmentName = 'e2e-note.txt';

  await test.step('create pending session via remote cwd picker', async () => {
    await createPendingSession(page);
    await expect(page.getByLabel('Send message')).toBeVisible();
  });

  await test.step('draft text and attachment persist when reopening pending session in same cwd', async () => {
    await page.getByLabel('Send message').fill(draftText);
    await page.getByLabel('Attachment files').setInputFiles({
      name: attachmentName,
      mimeType: 'text/plain',
      buffer: Buffer.from('hello from agentdeck e2e'),
    });
    await expect(page.getByText(attachmentName)).toBeVisible();

    await backToList(page);
    await createPendingSession(page);

    await expect(page.getByLabel('Send message')).toHaveValue(draftText);
    await expect(page.getByText(attachmentName)).toBeVisible();
  });

  await test.step('new session in this directory replaces pending session', async () => {
    const firstId = await sessionIdOf(page);
    await page.getByRole('button', { name: 'New session in this directory' }).click();
    await expect.poll(() => sessionIdOf(page)).not.toBe(firstId);
    expect(await sessionIdOf(page)).toMatch(/^pending-/);
  });

  await test.step('workspace changes page opens from session header cwd button', async () => {
    await page.getByRole('button', { name: 'View changes' }).click();
    const changesPage = page.locator('deck-changes-page');
    await expect(changesPage.locator('tap-navbar')).toBeVisible();
    await expect(changesPage.locator('deck-loading')).toHaveCount(0, { timeout: 30_000 });
    await changesPage.locator('tap-navbar').getByRole('button').first().click();
    await expect(changesPage).toHaveCount(0);
    await backToList(page);
  });
});
