import { expect, test } from '@playwright/test';
import { ADMIN_COOKIE, newSessionId, signToken } from '../lib/server/session-core';
import { fakeInjectedWallet } from './fake-wallet';

/**
 * Coins without an agent are switched on by `NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS`. This suite's build has it unset, so the
 * site must be what it was: no choice on the launch page, no tab on the home page, no coin page. The switched-on half is
 * `e2e-plain/` (playwright.plain.config.ts).
 */

test('switch unset: the launch page is the agent form alone, whatever the address asks for', async ({ page }) => {
  for (const url of ['/launch', '/launch?kind=plain']) {
    await page.goto(url);
    await expect(page.getByRole('heading', { name: 'Launch', level: 1 })).toBeVisible();
    await expect(page.getByText('One transaction: the coin, its pool, its agent treasury and a locked fee split.')).toBeVisible();
    await expect(page.getByTestId('launch-summary')).toBeVisible();
    await expect(page.getByTestId('launch-kind-choice')).toHaveCount(0);
    await expect(page.getByTestId('coin-launch-form')).toHaveCount(0);
  }
});

test('switch unset: the home page has no tab for these coins and their page answers not found', async ({ page }) => {
  await page.goto('/?tab=plain');
  await expect(page.getByRole('navigation', { name: 'Token lists' })).toBeVisible();
  await expect(page.getByTestId('tab-plain')).toHaveCount(0);
  await expect(page.getByTestId('coins-feed')).toHaveCount(0);
  // An unknown tab falls back to the first list, as before.
  await expect(page.getByRole('navigation', { name: 'Token lists' }).getByRole('link', { name: 'Newest' })).toHaveAttribute('aria-current', 'page');

  const res = await page.goto('/coin/0x3660612c2783162b4dc15e9dbaa460e79fcbbbbb');
  expect(res?.status()).toBe(404);
  await expect(page.getByTestId('coin-page')).toHaveCount(0);
});

test('switch unset: no wallet page of private balances and no link to it in the account menu', async ({ page }) => {
  for (const url of ['/wallet', '/wallet/0x00000000000000000000000000000000000e2e01']) {
    const res = await page.goto(url);
    expect(res?.status()).toBe(404);
    await expect(page.getByTestId('wallet-page')).toHaveCount(0);
  }
  await fakeInjectedWallet(page);
  await page.goto('/docs');
  await page.getByRole('banner').getByRole('button', { name: 'Connect wallet' }).click();
  await page.getByRole('menuitem', { name: /Browser wallet/ }).click();
  const account = page.getByRole('banner').getByRole('button', { name: /0x0000…2e01/ });
  await account.click();
  await expect(page.getByRole('menuitem', { name: 'Copy address' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Private balances' })).toHaveCount(0);
});

test('switch unset: the admin console has none of the panels of these coins', async ({ page, context, baseURL }) => {
  const token = await signToken({ k: 'admin', a: process.env.ADMIN_ADDRESSES!.split(',')[0]!, e: Math.floor(Date.now() / 1000) + 600, s: newSessionId() });
  await context.addCookies([{ name: ADMIN_COOKIE, value: token, url: baseURL! }]);
  await page.goto(`/console-${process.env.ADMIN_CONSOLE_SLUG!}`);
  await expect(page.getByRole('heading', { name: 'Launch fee' })).toBeVisible();
  const order = await page.locator('section h2').allTextContents();
  expect(order.slice(0, 3)).toEqual(['Launcher defaults', 'Launch fee', 'Platform config']);
  for (const name of ['Coin launcher', 'Launch factory', 'Platform fees from coins without an agent']) expect(order).not.toContain(name);
});
