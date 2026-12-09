import { test as base, expect, type Page } from '@playwright/test';
import type { Role } from '../../src/domain/permissions';

/** `page.goto` that also waits for React hydration, so clicks reach real handlers. */
export const test = base.extend({
  page: async ({ page }, use) => {
    const goto = page.goto.bind(page);
    page.goto = async (url, options) => {
      const res = await goto(url, options);
      await page.locator('html[data-hydrated="true"]').waitFor();
      return res;
    };
    await use(page);
  },
});

/** Signs in with the development login (needs DEV_LOGIN=1 on the dev server). */
export async function signInAs(page: Page, role: Role, returnTo = '/', lang: 'en' | 'es' = 'en') {
  await page.goto(`/auth/dev?role=${role}&lang=${lang}&returnTo=${encodeURIComponent(returnTo)}`);
}

export { expect };

/** A day starts empty (Nov 2026): copies the previous day's list, to confirm, unless this day already has it. */
export async function copyPreviousList(page: Page) {
  const copy = page.getByRole('button', { name: /^Copy the list from / });
  if (await copy.isVisible()) {
    await copy.click();
    // What matters is the copied lines; the toast that says so goes away by itself (too fast to catch on a slow CI).
    // Copying a whole day can take a while on a cold CI dev server.
    await expect(copy).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByRole('button', { name: /^Confirm \d+ to confirm$/ })).toBeVisible({ timeout: 20_000 });
  }
}
