import { expect, test } from '@playwright/test';
import { connectBrowserWallet, fakeInjectedWallet } from '../e2e/fake-wallet';

/**
 * Plain coins where a visitor browses coins besides the home lists (mock mode): the leaderboards they can be on, a
 * creator's public page and the connected wallet's profile. Each links to the coin's own page with the Plain coin mark.
 */

test('the volume and holders boards rank plain coins with agent coins, and the agent boards do not', async ({ page }) => {
  await page.goto('/leaderboards?board=holders');
  const plain = page.getByTestId('board-plain-coin');
  await expect(plain.first()).toBeVisible();
  await expect(plain.filter({ hasText: 'Quiet Ledger' })).toHaveAttribute('href', /^\/coin\/0x[0-9a-f]{40}$/i);
  await expect(page.getByRole('row').filter({ hasText: 'Quiet Ledger' }).getByTestId('plain-mark')).toBeVisible();

  await page.goto('/leaderboards?board=volume&period=all');
  await expect(page.getByTestId('board-plain-coin').filter({ hasText: 'Sat Stack' })).toBeVisible();
  // A pair without a dollar price has no dollar volume: counted, not ranked.
  await expect(page.getByTestId('board-plain-coin').filter({ hasText: 'Night Market' })).toHaveCount(0);
  await expect(page.getByTestId('board-read-time')).toContainText('1 plain coin on a pair without a dollar price, left out');
  await expect(page.getByText('A plain coin on a pair other than ETH or USDC counts at that pair’s dollar price now.')).toBeVisible();

  await page.goto('/leaderboards?board=agent-fees');
  await expect(page.getByRole('table')).toBeVisible();
  await expect(page.getByTestId('board-plain-coin')).toHaveCount(0);
});

test('a creator’s public page lists the plain coins they launched', async ({ page }) => {
  await page.goto('/?tab=plain');
  await page.getByTestId('coins-grid').getByTestId('coin-card').filter({ hasText: 'Harbor' }).click();
  const creator = await page.getByTestId('coin-creator').getByRole('link').first().getAttribute('title');
  expect(creator).toMatch(/^0x[0-9a-f]{40}$/i);
  await page.goto(`/u/${creator}`);
  const row = page.getByTestId('profile-plain-coin');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Harbor');
  await expect(row.getByTestId('plain-mark')).toBeVisible();
  await expect(row.getByRole('link').first()).toHaveAttribute('href', /^\/coin\/0x[0-9a-f]{40}$/i);
  await expect(page.getByText('Coins launched').first()).toBeVisible();
});

test('the profile lists the plain coins the wallet holds', async ({ page }) => {
  await fakeInjectedWallet(page);
  await page.goto('/profile');
  await connectBrowserWallet(page);
  const held = page.getByTestId('profile-plain-holding');
  await expect(held.first()).toBeVisible();
  await expect(held.first().getByTestId('plain-mark')).toBeVisible();
  await expect(held.first().getByRole('link')).toHaveAttribute('href', /^\/coin\/0x[0-9a-f]{40}$/i);
});
