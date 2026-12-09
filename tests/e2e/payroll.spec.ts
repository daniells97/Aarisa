import { expect, signInAs, test } from './fixtures';

// Payroll by dates (Dec 9 2026): one button approves the days and the payment; the owner can edit it again until it
// is marked paid. Uses the seeded June sample (Hovership, June 8 to 21: $13,389.00 in spec §9).
test.describe('payroll', () => {
  test.skip(({ isMobile }) => isMobile, 'desktop screen');
  test.describe.configure({ mode: 'serial' });
  const dates = '/payroll?from=2026-06-08&to=2026-06-21&client=hovership';

  test('by driver shows the June 8 to 21 Hovership total and the payment to approve', async ({ page }) => {
    await signInAs(page, 'owner', dates);
    await expect(page.getByText('$13,389.00').first()).toBeVisible();
    const payments = page.getByRole('region', { name: 'Payments for these dates' });
    await expect(payments).toContainText('$13,389.00');
    await expect(payments.getByRole('button', { name: 'Approve payment' })).toBeEnabled();
  });

  test('finance downloads the Excel but cannot approve', async ({ page }) => {
    await signInAs(page, 'finance', dates);
    await expect(page.getByText('$13,389.00').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve payment' })).toHaveCount(0);
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download Excel' }).click();
    expect((await download).suggestedFilename()).toBe('payroll-hovership-2026-06-08_2026-06-21.xlsx');
  });

  test('owner approves the days and the payment in one step, then edits it again', async ({ page }) => {
    await signInAs(page, 'owner', dates);
    const payments = page.getByRole('region', { name: 'Payments for these dates' });
    await payments.getByRole('button', { name: 'Approve payment' }).click();
    const dialog = page.getByRole('dialog', { name: 'Approve Hovership payment' });
    await dialog.getByRole('button', { name: 'Approve payment of $13,389.00' }).click();
    await expect(page.getByRole('status')).toContainText('Hovership payment approved.');
    await expect(payments.getByRole('button', { name: 'Edit' })).toBeVisible();
    await expect(payments.getByRole('button', { name: 'Mark as paid' })).toBeVisible();
    // Approved days are locked on the review screen.
    await page.goto('/hovership/week/2026-06-15');
    await expect(page.getByText(/approved/i).first()).toBeVisible();
    // Editing reopens it and frees the days; nothing is marked paid, so the next run starts the same.
    await page.goto(dates);
    await payments.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog', { name: 'Edit this payment?' }).getByRole('button', { name: 'Reopen to edit' }).click();
    await expect(page.getByRole('status')).toContainText('Payment reopened.');
    await expect(payments.getByRole('button', { name: 'Approve payment' })).toBeVisible();
  });

  test('dispatcher sees what drivers get, but no approve button and no file', async ({ page }) => {
    await signInAs(page, 'dispatcher', dates);
    await expect(page.getByText('$13,389.00').first()).toBeVisible();
    await expect(page.getByText('Profit')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Approve payment' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Download Excel' })).toHaveCount(0);
  });
});
