import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';

const unique = () => Math.random().toString(36).slice(2, 7);

async function join(context: BrowserContext, name: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/#/join/E2E-TEST');
  await page.getByTestId('join-name').fill(name);
  await page.getByTestId('join-submit').click();
  await page.getByTestId('room-item').filter({ hasText: 'general' }).click();
  await expect(page.getByTestId('net-state').first()).toHaveText('Online');
  return page;
}

async function say(page: Page, text: string) {
  await page.getByTestId('composer').fill(text);
  await page.getByTestId('composer').press('Enter');
}

async function setProfile(page: Page, profile: 'normal' | 'offline' | '2g' | 'flaky') {
  await page.getByTestId('net-chip').first().click();
  await page.getByTestId(`profile-${profile}`).check();
  await page.getByRole('button', { name: 'Close network lab' }).click();
}

const bodies = (page: Page) => page.getByTestId('message').locator('.msg-body').allInnerTexts();

test('two people chat while one goes offline and comes back: nothing lost, nothing doubled', async ({
  browser,
}) => {
  const id = unique();
  const amina = await join(await browser.newContext(), `Amina ${id}`);
  const baraka = await join(await browser.newContext(), `Baraka ${id}`);

  await say(amina, 'hello Baraka');
  await expect(baraka.getByTestId('message').filter({ hasText: 'hello Baraka' })).toHaveCount(1);

  // Baraka loses the network, writes two messages. Amina writes one meanwhile.
  await setProfile(baraka, 'offline');
  await expect(baraka.getByTestId('net-state').first()).toContainText('Offline');
  await say(baraka, 'sent while offline #1');
  await say(baraka, 'sent while offline #2');
  await expect(baraka.getByTestId('offline-banner')).toContainText(
    '2 messages are saved on this device',
  );
  await expect(
    baraka.getByTestId('message').filter({ hasText: 'while offline' }).first(),
  ).toHaveAttribute('data-status', 'sending');
  await say(amina, 'are you there?');
  await expect(amina.getByTestId('message').filter({ hasText: 'are you there?' })).toHaveCount(1);
  await expect(amina.getByTestId('message').filter({ hasText: 'while offline' })).toHaveCount(0);

  // Back online: both queued messages arrive once, and Baraka catches up on what he missed.
  await setProfile(baraka, 'normal');
  await expect(amina.getByTestId('message').filter({ hasText: 'while offline #1' })).toHaveCount(1);
  await expect(amina.getByTestId('message').filter({ hasText: 'while offline #2' })).toHaveCount(1);
  await expect(baraka.getByTestId('message').filter({ hasText: 'are you there?' })).toHaveCount(1);
  await expect(baraka.getByTestId('offline-banner')).toHaveCount(0);

  const expected = [
    'hello Baraka',
    'are you there?',
    'sent while offline #1',
    'sent while offline #2',
  ];
  await expect.poll(() => bodies(amina)).toEqual(expected);
  await expect.poll(() => bodies(baraka)).toEqual(expected);

  // Amina can see her message was delivered/read by Baraka, who has it open.
  await expect(amina.getByTestId('message').filter({ hasText: 'are you there?' })).toHaveAttribute(
    'data-status',
    /delivered|read/,
  );
});

test('a message written offline survives a reload and is sent exactly once afterwards', async ({
  browser,
}) => {
  const id = unique();
  const cb = await browser.newContext();
  const amina = await join(await browser.newContext(), `Amina ${id}`);
  const baraka = await join(cb, `Baraka ${id}`);

  await setProfile(baraka, 'offline');
  await say(baraka, 'typed offline, then the tab reloaded');
  await expect(baraka.getByTestId('unsent-count').first()).toHaveText('1 unsent');

  await baraka.reload();
  await baraka.getByTestId('room-item').filter({ hasText: 'general' }).click();
  const pending = baraka
    .getByTestId('message')
    .filter({ hasText: 'typed offline, then the tab reloaded' });
  await expect(pending).toHaveCount(1);
  await expect(pending).toHaveAttribute('data-status', 'sending');
  await expect(amina.getByTestId('message').filter({ hasText: 'typed offline' })).toHaveCount(0);

  await setProfile(baraka, 'normal');
  await expect(
    amina.getByTestId('message').filter({ hasText: 'typed offline, then the tab reloaded' }),
  ).toHaveCount(1);
  await expect(pending).toHaveAttribute('data-status', /sent|delivered|read/);
  await expect(baraka.getByTestId('unsent-count')).toHaveCount(0);
  await baraka.waitForTimeout(1000);
  await expect(amina.getByTestId('message').filter({ hasText: 'typed offline' })).toHaveCount(1);
});

test('the app opens with no network at all, from the cached shell and the local message cache', async ({
  browser,
}) => {
  const id = unique();
  const context = await browser.newContext();
  const page = await join(context, `Wanjiru ${id}`);
  await say(page, 'cached for later');
  await expect(page.getByTestId('message').filter({ hasText: 'cached for later' })).toHaveCount(1);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  // let the service worker finish precaching
  await page.waitForTimeout(1000);
  await context.setOffline(true);
  await page.reload();
  await page.getByTestId('room-item').filter({ hasText: 'general' }).click();
  await expect(page.getByTestId('message').filter({ hasText: 'cached for later' })).toHaveCount(1);
  await expect(page.getByTestId('offline-banner')).toBeVisible();
  await say(page, 'written with no network');
  await expect(
    page.getByTestId('message').filter({ hasText: 'written with no network' }),
  ).toHaveAttribute('data-status', 'sending');
  await context.setOffline(false);
  await expect(
    page.getByTestId('message').filter({ hasText: 'written with no network' }),
  ).toHaveAttribute('data-status', /sent|delivered|read/, { timeout: 30_000 });
});
