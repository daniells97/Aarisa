import { expect, signInAs, test } from './fixtures';

// Payroll by dates (Dec 9 2026): the T-Force payment for June 15 to 21 waits for the open differences and the
// e-commerce rate; Puma is paid as one party (a contractor).
test.describe('T-Force payroll', () => {
  test.skip(({ isMobile }) => isMobile, 'desktop screen');

  test('the payment waits for the differences and the e-commerce rate, and pays Puma as one party', async ({ page }) => {
    await signInAs(page, 'owner', '/payroll?from=2026-06-15&to=2026-06-21&client=tforce');
    const payments = page.getByRole('region', { name: 'Payments for these dates' });
    await expect(payments).toContainText('There are 3 open differences on these dates.');
    await expect(payments.getByRole('button', { name: 'Approve payment' })).toHaveCount(0);
    await expect(payments.getByRole('link', { name: 'Solve them' })).toBeVisible();
    await expect(page.getByText(/No E-commerce \(T-Force\) rate since Jun 15/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Add this rate' })).toBeVisible();
    const puma = page.locator('.pdt-person', { hasText: 'Puma' });
    await expect(puma).toContainText('Contractor');
    await expect(puma).toContainText('685 pieces');
  });
});
