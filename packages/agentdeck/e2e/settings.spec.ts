import { expect, test } from '@playwright/test';

test('relay guide, pairing input visibility, skills, language switch, and release notes', async ({ page }) => {
  await page.goto('/');

  await test.step('first load shows relay guide and can be dismissed and reopened', async () => {
    await expect(page.getByRole('button', { name: 'Try Playground' })).toBeVisible();
    await page.getByRole('button', { name: 'Got it' }).click();
    await expect(page.getByRole('button', { name: 'Try Playground' })).toBeHidden();

    await page.getByRole('button', { name: 'Setup guide' }).click();
    await expect(page.getByRole('button', { name: 'Try Playground' })).toBeVisible();
    await page.getByRole('button', { name: 'Got it' }).click();
    await expect(page.getByRole('button', { name: 'Try Playground' })).toBeHidden();
  });

  await test.step('pairing ID input toggles visibility', async () => {
    const input = page.getByLabel('Connect to Remote');
    await expect(input).toHaveAttribute('type', 'password');
    await input.fill('adk1_demo_pairing_id');

    await page.getByRole('button', { name: 'Show Pairing ID' }).click();
    await expect(input).toHaveAttribute('type', 'text');
    await expect(input).toHaveValue('adk1_demo_pairing_id');

    await page.getByRole('button', { name: 'Hide Pairing ID' }).click();
    await expect(input).toHaveAttribute('type', 'password');
  });

  await test.step('more settings: toggle display skill and persist across reload', async () => {
    await page.getByRole('button', { name: 'More settings' }).click();
    await expect(page.locator('deck-more-settings').getByText('Display skills')).toBeVisible();

    await page.locator('deck-more-settings').getByText('Display skills').click();
    const displaySkills = page.locator('deck-display-skills-settings');
    const widgetsSwitch = displaySkills.locator('tap-switch[aria-label="Widgets"]');
    await expect(widgetsSwitch).toBeVisible();

    const before = (await widgetsSwitch.getAttribute('checked')) !== null;
    await widgetsSwitch.click();
    if (before) {
      await expect(widgetsSwitch).not.toHaveAttribute('checked', '');
    } else {
      await expect(widgetsSwitch).toHaveAttribute('checked', '');
    }

    await page.reload();
    await page.getByRole('button', { name: 'More settings' }).click();
    await page.locator('deck-more-settings').getByText('Display skills').click();
    const persistedSwitch = page.locator('deck-display-skills-settings tap-switch[aria-label="Widgets"]');
    await expect(persistedSwitch).toBeVisible();
    if (before) {
      await expect(persistedSwitch).not.toHaveAttribute('checked', '');
    } else {
      await expect(persistedSwitch).toHaveAttribute('checked', '');
    }
    // Restore original toggle state.
    await persistedSwitch.click();
  });

  await test.step('more settings: switch language and verify persistence', async () => {
    await page.locator('deck-display-skills-settings tap-navbar').getByRole('button').first().click();
    await expect(page.locator('deck-display-skills-settings')).toHaveCount(0);

    await page.locator('deck-more-settings').getByText('Language', { exact: true }).click();
    const langPage = page.locator('deck-language-settings');
    await expect(langPage.getByText('简体中文')).toBeVisible();

    await langPage.getByText('简体中文').click();
    await expect(langPage.getByText('语言', { exact: true })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('button', { name: '更多设置' })).toBeVisible();

    // Switch back to English.
    await page.getByRole('button', { name: '更多设置' }).click();
    await page.locator('deck-more-settings').getByText('语言', { exact: true }).click();
    await page.locator('deck-language-settings').getByText('English').click();
    await expect(page.locator('deck-language-settings').getByText('Language', { exact: true })).toBeVisible();
  });

  await test.step('more settings: release notes opens changelog entries', async () => {
    await page.locator('deck-language-settings tap-navbar').getByRole('button').first().click();
    await expect(page.locator('deck-language-settings')).toHaveCount(0);

    const releaseNotesGroup = page.locator('deck-more-settings tap-cell-group').last();
    await releaseNotesGroup.scrollIntoViewIfNeeded();
    await releaseNotesGroup.getByText('Release notes', { exact: true }).click();
    const changelog = page.locator('deck-changelog');
    await expect(changelog.locator('section').first()).toBeVisible();
  });
});
