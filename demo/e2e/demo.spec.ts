import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const PHONES = ['Amina', 'Baraka', 'Chebet'];

async function open(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByTestId('verdict')).toHaveAttribute('data-ok', 'true');
}

async function say(page: Page, who: string, text: string): Promise<void> {
  await page.getByLabel(`Message from ${who}`).fill(text);
  await page.getByRole('button', { name: 'Send' }).nth(PHONES.indexOf(who)).click();
}

const chat = (page: Page, who: string) =>
  page.getByRole('log', { name: new RegExp(`${who}'s phone`) });

test('starts converged with the seeded messages, a banner and one h1', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(page.getByText('Static demo.')).toBeVisible();
  await expect(page.getByTestId('srv-count')).toHaveText('5');
  for (const who of PHONES) await expect(chat(page, who).getByRole('listitem')).toHaveCount(5);
});

test('messages written offline arrive once and in order after the link returns', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('button', { name: 'Cut Baraka’s link' }).click();
  await expect(page.getByTestId('link-Baraka')).toHaveText('Offline');
  await say(page, 'Baraka', 'first while offline');
  await say(page, 'Baraka', 'second while offline');
  await expect(page.getByTestId('outbox-Baraka')).toContainText('2 waiting');
  await expect(page.getByTestId('srv-count')).toHaveText('5');

  await page.getByRole('button', { name: 'Restore Baraka’s link' }).click();
  await expect(page.getByTestId('verdict')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('srv-count')).toHaveText('7');
  for (const who of PHONES) {
    const items = chat(page, who).getByRole('listitem');
    await expect(items).toHaveCount(7);
    await expect(items.nth(5)).toContainText('first while offline');
    await expect(items.nth(6)).toContainText('second while offline');
  }
});

test('a lost acknowledgement leaves one stored row and the phones still agree', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('button', { name: 'Drop Chebet’s acknowledgements' }).click();
  await say(page, 'Chebet', 'did this arrive?');
  await expect(page.getByTestId('srv-count')).toHaveText('6');
  await expect(page.getByTestId('outbox-Chebet')).toContainText('1 waiting');
  // A heartbeat or a resend settles it within about fifteen seconds; either way it is stored once.
  await expect(page.getByTestId('outbox-Chebet')).toContainText('0 waiting', { timeout: 25_000 });
  await expect(page.getByTestId('verdict')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('srv-count')).toHaveText('6');
  await expect(page.getByTestId('srv-stored')).toHaveText('1');
  await expect(page.getByTestId('rows').getByText('did this arrive?')).toHaveCount(1);
  for (const who of PHONES) {
    await expect(chat(page, who).getByText('did this arrive?')).toHaveCount(1);
  }
});

test('a message waiting in the outbox survives restarting the app', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Cut Baraka’s link' }).click();
  await say(page, 'Baraka', 'written before the restart');
  await page.getByRole('button', { name: 'Restart Baraka’s app' }).click();
  await expect(page.getByTestId('outbox-Baraka')).toContainText('1 waiting');
  await page.getByRole('button', { name: 'Restore Baraka’s link' }).click();
  await expect(page.getByTestId('verdict')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('rows').getByText('written before the restart')).toHaveCount(1);
});

test('reset restores the seed data', async ({ page }) => {
  await open(page);
  await say(page, 'Amina', 'a message to throw away');
  await expect(page.getByTestId('srv-count')).toHaveText('6');
  await page.getByTestId('reset').click();
  await expect(page.getByTestId('verdict')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('srv-count')).toHaveText('5');
});

test('an empty message is refused next to the field', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Send' }).first().click();
  await expect(page.getByText('Type a message first.')).toBeVisible();
});

test('makes no request to any other origin and works offline after the first load', async ({
  page,
  context,
  baseURL,
}) => {
  const foreign: string[] = [];
  page.on('request', (r) => {
    if (!r.url().startsWith(baseURL as string) && !r.url().startsWith('data:'))
      foreign.push(r.url());
  });
  await open(page);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
  await expect(page.getByTestId('verdict')).toHaveAttribute('data-ok', 'true');
  expect(foreign).toEqual([]);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByTestId('verdict')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kikao network lab');
});
