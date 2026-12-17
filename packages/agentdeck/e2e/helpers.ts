import { expect, type Page } from '@playwright/test';

export const pairingId = process.env.E2E_PAIRING_ID || '';
// Relative to the directory the cwd picker opens in; defaults to creating directly in the opened directory.
export const cwd = process.env.E2E_CWD ? process.env.E2E_CWD.split('/').filter(Boolean) : [];

export const sessionIdOf = (page: Page) =>
  page.locator('deck-session-page').evaluate((element) => (element as unknown as { sessionId: string }).sessionId);

export const sessionRow = (page: Page, sessionId: string) =>
  page.locator(`tap-swipeout[data-session-id="${sessionId}"]`);

// Wait for the pop animation to finish; taps during it are lost.
export const backToList = async (page: Page) => {
  await page.getByRole('button', { name: 'Back to session list' }).click();
  await expect(page.locator('deck-session-page')).toHaveCount(0);
};

export const expectConnected = (page: Page) =>
  expect(page.getByText('Remote connected')).toBeVisible({ timeout: 60_000 });

export const connectToHost = async (page: Page) => {
  await page.goto('/');
  if (pairingId) {
    await page.getByRole('button', { name: 'Got it' }).click();
    await page.getByLabel('Connect to Remote').fill(pairingId);
    await page.getByRole('button', { name: 'Save & Connect' }).click();
  } else {
    await page.getByRole('button', { name: 'Try Playground' }).click();
  }
  await expectConnected(page);
};

export const createPendingSession = async (page: Page, segments = cwd) => {
  await page.getByRole('button', { name: 'New Session' }).click();
  for (const name of segments) {
    await page.getByRole('button', { name, exact: true }).click();
  }
  await page.getByRole('button', { name: 'Create session here' }).click();
  const sessionId = await sessionIdOf(page);
  expect(sessionId).toMatch(/^pending-/);
  return sessionId;
};
