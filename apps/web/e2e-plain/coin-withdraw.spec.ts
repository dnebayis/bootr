import { expect, test } from '@playwright/test';

/**
 * A creator's share of a plain coin's tax, in mock mode (lib/coins/mock.ts holds a mock fee escrow): mock mode's
 * visitor stands in for the coin's creator, sees what waits in the coin's paired asset, and withdraws it.
 */

const HRBR = '/coin/0xcc2ea48cdc6e34f4e73094c74b269778841cbbbb';

test('the creator sees its share of the tax waiting in USDC and withdraws it; the balance goes to zero', async ({ page }) => {
  await page.goto(HRBR);
  const panel = page.getByTestId('coin-withdraw');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('of this coin’s tax. It adds up here until you withdraw it to your wallet.');
  await expect(panel).toContainText('One balance per asset holds your share from every coin that pays you, so it can include other coins.');
  await expect(panel.getByTestId('withdraw-paired')).toContainText('USDC ready to withdraw');
  await expect(panel.getByTestId('withdraw-paired-amount')).toHaveText('18.5 USDC');
  // The creator holds none of the coin itself in the escrow (the burn share is the dead address's), so no row for it.
  await expect(panel.getByTestId('withdraw-coin')).toHaveCount(0);
  // Nothing about the contracts behind it on this page.
  await expect(panel).not.toContainText(/escrow|slot|hook/i);

  await panel.getByRole('button', { name: 'Withdraw USDC' }).click();
  await expect(page.getByText('Mock: Withdraw USDC sent')).toBeVisible();
  await expect(panel.getByTestId('withdraw-paired-amount')).toHaveText('0 USDC');
  await expect(panel.getByRole('button', { name: 'Withdraw USDC' })).toBeDisabled();
});

test('a coin paired with ETH shows the share in ETH', async ({ page }) => {
  await page.goto('/coin/0x3660612c2783162b4dc15e9dbaa460e79fcbbbbb');
  const panel = page.getByTestId('coin-withdraw');
  await expect(panel.getByTestId('withdraw-paired-amount')).toHaveText('0.0421 ETH');
  await expect(panel.getByRole('button', { name: 'Withdraw ETH' })).toBeEnabled();
});
