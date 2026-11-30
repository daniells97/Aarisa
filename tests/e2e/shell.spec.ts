import { expect, signInAs, test } from './fixtures';

test.beforeEach(async ({ page }) => signInAs(page, 'owner', '/styleguide'));

test('shell shows the sidebar on desktop and the tab bar on phones', async ({ page, isMobile }) => {
  await expect(page.getByRole('heading', { name: 'Components', level: 1 })).toBeVisible();
  const navs = page.getByRole('navigation', { name: 'Main' });
  if (isMobile) {
    // Home, Extras (extra jobs, notes and loans), Today in the middle, History, Setup.
    const bar = page.locator('nav.tabbar');
    await expect(bar.getByRole('button', { name: 'Extras' })).toBeVisible();
    await expect(bar.getByRole('link', { name: 'History' })).toBeVisible();
    await expect(bar.getByRole('link', { name: 'Setup' })).toBeVisible();
    const box = await bar.getByRole('link', { name: 'Today' }).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await bar.getByRole('button', { name: 'Extras' }).click();
    const sheet = page.getByRole('dialog', { name: 'Extras, notes and loans' });
    await expect(sheet.getByRole('link', { name: 'Extra jobs' })).toBeVisible();
    await sheet.getByRole('button', { name: 'Notes and loans' }).click();
    await expect(page.getByRole('dialog', { name: 'Notes and loans' }).getByRole('combobox')).toBeVisible();
  } else {
    await expect(navs.getByRole('link', { name: 'Setup' })).toBeVisible();
  }
});

test('toast offers undo and a disabled button explains why', async ({ page }) => {
  await page.getByRole('button', { name: 'Show a toast' }).click();
  await expect(page.getByRole('status')).toContainText('Route 9000E changed');
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('status')).toContainText('Change undone');
  const approve = page.getByRole('button', { name: 'Approve $13,389.00' });
  await expect(approve).toBeDisabled();
  await expect(approve).toHaveAccessibleDescription(/3 open exceptions/);
});

test('dialog closes with Escape', async ({ page }) => {
  await page.getByRole('button', { name: 'Open dialog' }).click();
  await expect(page.getByRole('dialog', { name: 'Approve payroll' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
});
