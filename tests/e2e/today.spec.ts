import { copyPreviousList, expect, signInAs, test } from './fixtures';

// On a phone each person is one line; tap it to see and change the details (Dec 9 2026).
async function openLine(page: import('@playwright/test').Page, isMobile: boolean, name: string) {
  if (isMobile) await page.getByRole('button', { name: `Show ${name}` }).click();
}

test("June 18 shows the sample list and the unknown name on 9000Z", async ({ page }) => {
  await signInAs(page, 'dispatcher', '/tforce/today?date=2026-06-18');
  await expect(page.getByRole('heading', { name: 'Daily operations' })).toBeVisible();
  await expect(page.getByText('Who drove 9000Z?')).toBeVisible();
  await expect(page.getByText('the new guy from Puma').locator('visible=true').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add under Puma' })).toBeVisible();
});

test('a dispatcher types a name to change a route, sees the toast and undoes it', async ({ page }) => {
  await signInAs(page, 'dispatcher', '/tforce/today?date=2027-01-04');
  await copyPreviousList(page);
  const picker = page.getByRole('combobox', { name: /Person for 9000A on/ }).locator('visible=true');
  const before = await picker.getAttribute('placeholder');
  await picker.click();
  await picker.fill('norwin');
  await page.getByRole('option', { name: 'Norwin Saloman' }).click();
  await expect(page.getByRole('status')).toContainText('9000A is now Norwin Saloman.');
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('status')).toContainText('Change undone.');
  await expect(picker).toHaveAttribute('placeholder', before!);
});

test('a name that is not on the list opens the driver form (same as Drivers and rates), then is assigned', async ({ page, isMobile }) => {
  test.skip(isMobile, 'one device is enough; it writes data');
  const name = `E2E Driver ${Date.now()}`;
  await signInAs(page, 'dispatcher', '/tforce/today?date=2027-01-05');
  await copyPreviousList(page);
  const picker = page.getByRole('combobox', { name: /Person for 9000B on/ }).locator('visible=true');
  await picker.click();
  await picker.fill(name);
  await page.getByRole('option', { name: `Add “${name}” as a new driver` }).click();
  // The same driver form as Drivers and rates, with the typed name already in it.
  const form = page.getByRole('dialog', { name: 'Add driver' });
  await expect(form.getByLabel('Full name (as on the license)')).toHaveValue(name);
  await form.getByLabel('Email').fill('e2e.driver@example.com');
  await form.getByLabel("Driver's license number").fill('d7654321');
  await form.getByLabel('Home address').fill('1 Test St, Oakland CA');
  await form.getByRole('group', { name: 'Emergency contact' }).getByLabel('Name').fill('E2E Contact');
  await form.getByRole('group', { name: 'Emergency contact' }).getByLabel('Phone').fill('+14155550199');
  await form.getByRole('button', { name: 'Save driver' }).click();
  await expect(page.getByRole('status')).toContainText(`9000B is now ${name}.`);
  await expect(picker).toHaveAttribute('placeholder', name);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('status')).toContainText('Change undone.');
});

test('add a record (driver code, who drives it) as a new line in the list; it saves by itself', async ({ page, isMobile }) => {
  test.skip(isMobile, 'one device is enough; it writes data');
  const code = `E2E${String(Date.now()).slice(-5)}`;
  await signInAs(page, 'owner', '/tforce/today?date=2027-01-05');
  await page.getByRole('button', { name: 'Add record' }).first().click();
  const line = page.locator('tr.new-record');
  // Driver first, then driver code: typing the code before picking the person saves both together.
  const codePicker = line.getByRole('combobox').nth(1);
  await codePicker.click();
  await codePicker.fill(code);
  await page.getByRole('option', { name: `+ New driver “${code}”` }).click();
  const who = line.getByRole('combobox').first();
  await who.click();
  // Someone not on the day's list yet (a person already on a code can't be on a second line).
  await who.fill('Angel Orlando');
  await page.getByRole('option', { name: /Angel Orlando/ }).click();
  await expect(page.locator('.toasts')).toContainText(`${code} saved with Angel Orlando.`);
  await expect(page.getByText(code, { exact: true }).locator('visible=true').first()).toBeVisible();
});

test('finance sees the list but cannot change it', async ({ page, isMobile }) => {
  await signInAs(page, 'finance', '/tforce/today?date=2026-06-18');
  await expect(page.getByText("You can see the list; operators and the admin change it.")).toBeVisible();
  await openLine(page, isMobile, 'Robert Arteaga');
  await expect(page.getByRole('combobox', { name: /Person for 9000A on/ }).locator('visible=true')).toBeDisabled();
});

test("each person's notes and loans, and an extra job for them, open from the daily list", async ({ page, isMobile }) => {
  await signInAs(page, 'dispatcher', '/tforce/today?date=2026-06-18');
  await openLine(page, isMobile, 'Robert Arteaga');
  await page.getByRole('button', { name: 'Notes and loans of Robert Arteaga' }).locator('visible=true').first().click();
  await expect(page.getByRole('dialog', { name: 'Robert Arteaga: rate, notes and loans' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: 'Log an extra job for Robert Arteaga' }).locator('visible=true').first().click();
  await expect(page).toHaveURL(/extra-jobs\/new\?.*payee=d%3A/);
});

test('Hovership tab shows each person with a status, like T-Force', async ({ page }) => {
  await signInAs(page, 'viewer', '/hovership/today?date=2026-06-18');
  await expect(page.getByRole('tab', { name: 'Hovership' }).or(page.getByRole('link', { name: 'Hovership', exact: true })).first()).toBeVisible();
  await expect(page.getByText('Confirmed', { exact: true }).locator('visible=true').first()).toBeVisible();
  await expect(page.getByRole('link', { name: /^Log an extra job for/ })).toHaveCount(0);
});

test('a day already checked against the client report asks to confirm, with a box to tick, before any change', async ({ page, isMobile }) => {
  await signInAs(page, 'dispatcher', '/tforce/today?date=2026-06-16');
  await expect(page.getByText(/already checked against the T-Force report/)).toBeVisible();
  // Opening a line only shows it: no question yet.
  await openLine(page, isMobile, 'Robert Arteaga');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('.today-list input:visible').first().click();
  const ask = page.getByRole('dialog', { name: /Change .*June 16\? It's already checked/ });
  await expect(ask).toBeVisible();
  const yes = ask.getByRole('button', { name: 'Yes, change it' });
  await expect(yes).toBeDisabled();
  await ask.getByLabel('I understand this can change the check and the payroll').check();
  await expect(yes).toBeEnabled();
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toHaveCount(0);
  // Viewing a person's notes never asks.
  await page.getByRole('button', { name: /Notes and loans of/ }).locator('visible=true').first().click();
  await expect(page.getByRole('dialog', { name: /notes and loans/ })).toBeVisible();
});
