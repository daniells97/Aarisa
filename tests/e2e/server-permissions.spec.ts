import { expect, signInAs, test } from './fixtures';

// Rule 9: roles are enforced on the server. These go straight to server endpoints, not through the UI.
test.describe('server-side permissions', () => {
  test.skip(({ isMobile }) => isMobile, 'same server for every device');

  test('payroll file: 401 signed out, 403 for dispatchers, Excel for finance', async ({ page, request }) => {
    const file = '/payroll-detail-export?from=2026-06-08&to=2026-06-21&client=hovership';
    expect((await request.get(file, { maxRedirects: 0 })).status()).toBe(401);
    await signInAs(page, 'dispatcher');
    expect((await page.request.get(file)).status()).toBe(403);
    await signInAs(page, 'finance');
    const res = await page.request.get(file);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('spreadsheetml');
    expect(res.headers()['content-disposition']).toContain('payroll-hovership-2026-06-08_2026-06-21.xlsx');
  });

  test('a dispatcher cannot open owner-only or money pages', async ({ page }) => {
    await signInAs(page, 'dispatcher');
    for (const path of ['/settings/team', '/settings/audit']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { name: "You don't have access to this page" })).toBeVisible();
    }
  });

  test('the development sign-in is refused for unknown roles', async ({ request }) => {
    expect((await request.get('/auth/dev?role=admin', { maxRedirects: 0 })).status()).toBe(404);
  });
});
