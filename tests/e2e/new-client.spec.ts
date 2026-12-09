import { expect, signInAs, test } from './fixtures';

// Stage 6c: a client the code has never heard of, set up from the screens only.
test.describe('new client', () => {
  test.skip(({ isMobile }) => isMobile, 'desktop screen');

  test('owner creates a client, reads a sample report to set its layout, and gets its screens in the menu', async ({ page }) => {
    await signInAs(page, 'owner', '/settings/rates?tab=clients');
    await page.getByRole('button', { name: 'New client' }).click();
    const dialog = page.getByRole('dialog', { name: 'New client' });
    await dialog.getByLabel('Name people see').fill('E2E Parcel');
    await dialog.getByLabel('First day of a pay period').fill('2027-02-01');
    await dialog.getByLabel('Client pays in (days)').fill('15');
    await dialog.getByRole('button', { name: 'Create client' }).click();
    await expect(page.getByRole('status')).toContainText('E2E Parcel created');

    const panel = page.getByRole('region', { name: 'E2E Parcel' });
    await panel.getByRole('button', { name: 'How the E2E Parcel report is read' }).click();
    const layout = page.getByRole('dialog');
    await layout.locator('input[type=file]').setInputFiles({ name: 'sample.csv', mimeType: 'text/csv', buffer: Buffer.from('Delivery Date,Route ID,Packages,Comments\n2027-02-01,BP-01,132,\n') });
    await expect(layout).toContainText('4 columns read from sample.csv');
    await expect(layout.getByLabel('What Delivery Date is')).toHaveValue('work_date');
    await expect(layout.getByLabel('What Route ID is')).toHaveValue('route_code');
    await expect(layout.getByLabel('What Packages is')).toHaveValue('quantity');
    await layout.getByLabel('Service name').fill('Package');
    await layout.getByRole('button', { name: 'Save layout' }).click();
    await expect(page.getByRole('status')).toContainText('Layout saved');

    await page.reload();
    // No menu item of its own: Daily operations has a tab per client.
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Daily operations' })).toHaveCount(1);
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Daily operations' }).click();
    await page.getByRole('navigation', { name: 'Contracts' }).getByRole('link', { name: 'E2E Parcel' }).click();
    await expect(page).toHaveURL(/op=e2e_parcel/);
    await expect(page.getByText("E2E Parcel's report next Monday")).toBeVisible();

    // Its own tab next to T-Force and Hovership on the daily screen (client report, Dec 3 2026).
    const tabs = page.getByRole('navigation', { name: 'Contracts' });
    await expect(tabs.getByRole('link', { name: 'E2E Parcel' })).toHaveAttribute('aria-current', 'page');
    await expect(tabs.getByRole('link', { name: 'T-Force' })).not.toHaveAttribute('aria-current', 'page');
    await tabs.getByRole('link', { name: 'T-Force' }).click();
    await expect(page).toHaveURL(/\/tforce\/today\?date=[\d-]+$/);
    await page.getByRole('navigation', { name: 'Contracts' }).getByRole('link', { name: 'E2E Parcel' }).click();
    await expect(page).toHaveURL(/op=e2e_parcel/);

    // No work recorded yet, so besides closing it the owner can delete it, and its tab goes away.
    await page.goto('/settings/rates?tab=clients');
    await page.getByRole('region', { name: 'E2E Parcel' }).getByRole('button', { name: 'Close the E2E Parcel contract' }).click();
    const closing = page.getByRole('dialog', { name: 'Close the E2E Parcel contract' });
    await closing.getByRole('button', { name: 'Delete client' }).click();
    await closing.getByRole('button', { name: 'Yes, delete' }).click();
    await expect(page.getByRole('status')).toContainText('E2E Parcel deleted');
    await expect(page.getByRole('region', { name: 'E2E Parcel' })).toHaveCount(0);
  });

  test('a client with work can only be closed, and can be reopened', async ({ page }) => {
    await signInAs(page, 'owner', '/settings/rates?tab=clients');
    const panel = page.getByRole('region', { name: 'T-Force' });
    await panel.getByRole('button', { name: 'Close the T-Force contract' }).click();
    const closing = page.getByRole('dialog', { name: 'Close the T-Force contract' });
    await expect(closing.getByLabel('Last day of work')).toBeVisible();
    await expect(closing.getByRole('button', { name: 'Delete client' })).toHaveCount(0);
    await closing.getByRole('button', { name: 'Close contract' }).click();
    await expect(page.getByRole('status')).toContainText('T-Force contract closed');
    await expect(panel.locator('td').getByText(/Closed since/)).toBeVisible();
    await panel.getByRole('button', { name: 'Reopen the T-Force contract' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Reopen' }).click();
    await expect(page.getByRole('status')).toContainText('T-Force contract reopened');
  });
});
