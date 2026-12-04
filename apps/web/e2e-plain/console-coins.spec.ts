import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { ADMIN_COOKIE, newSessionId, signToken } from '../lib/server/session-core';

/**
 * The admin console's panels of coins without an agent, switched on, in mock mode (lib/coins/mock.ts `mockCoinAdmin`:
 * the deploy script's defaults, one blocked pair, a pending owner on the factory, one pair over the mirror's cap). Each
 * write is a mock toast that changes the mock state, as the chain would.
 */

const SLUG = process.env.ADMIN_CONSOLE_SLUG!;
const ADMIN = process.env.ADMIN_ADDRESSES!.split(',')[0]!;

async function openConsole(page: Page, context: BrowserContext, baseURL: string | undefined) {
  const token = await signToken({ k: 'admin', a: ADMIN, e: Math.floor(Date.now() / 1000) + 600, s: newSessionId() });
  await context.addCookies([{ name: ADMIN_COOKIE, value: token, url: baseURL! }]);
  await page.goto(`/console-${SLUG}`);
  await expect(page.getByRole('heading', { name: 'Console', level: 1 })).toBeVisible();
}

test('coin launcher: owner, pause and resume, the defaults form, the launch fee, private launches, blocked pairs', async ({ page, context, baseURL }) => {
  await openConsole(page, context, baseURL);
  const panel = page.getByTestId('coin-launcher-panel');
  await expect(panel).toBeVisible();
  // After the existing launcher panels.
  const order = await page.locator('section h2').allTextContents();
  expect(order.indexOf('Coin launcher')).toBeGreaterThan(order.indexOf('Launch fee'));

  await expect(panel.getByTestId('coin-launcher-pending-owner')).toHaveText('None');
  await expect(panel.getByTestId('coin-launcher-paused')).toHaveText('Open');
  await panel.getByRole('button', { name: 'Pause launches' }).click();
  await expect(page.getByText('Mock: Pause launches sent')).toBeVisible();
  await expect(panel.getByTestId('coin-launcher-paused')).toHaveText('Paused');
  await panel.getByRole('button', { name: 'Resume launches' }).click();
  await expect(panel.getByTestId('coin-launcher-paused')).toHaveText('Open');

  const defaults = panel.getByTestId('coin-defaults');
  await expect(defaults.locator('#cd-platformShareBps')).toHaveValue('3000');
  await expect(defaults.locator('#cd-minTaxPct')).toHaveValue('1');
  await expect(defaults.locator('#cd-maxTaxPct')).toHaveValue('5');
  await expect(defaults.getByRole('button', { name: 'Send setCoinDefaults' })).toBeDisabled();
  await defaults.locator('#cd-platformShareBps').fill('900');
  await expect(defaults.getByTestId('coin-defaults-problems')).toHaveText('Platform share must be 1000 to 5000 bps.');
  await expect(defaults.getByRole('button', { name: 'Send setCoinDefaults' })).toBeDisabled();
  await defaults.locator('#cd-platformShareBps').fill('2500');
  await defaults.locator('#cd-maxTaxPct').fill('4');
  await defaults.getByRole('button', { name: 'Send setCoinDefaults' }).click();
  await expect(page.getByText('Mock: setCoinDefaults sent')).toBeVisible();
  await expect(defaults.locator('#cd-platformShareBps')).toHaveValue('2500');
  await expect(defaults.locator('#cd-maxTaxPct')).toHaveValue('4');
  await expect(defaults.getByRole('button', { name: 'Send setCoinDefaults' })).toBeDisabled();

  const fee = panel.getByTestId('coin-launch-fee');
  await fee.locator('#coin-launch-fee').fill('0.06');
  await expect(fee).toContainText('The fee must be at most 0.05 ETH.');
  await expect(fee.getByRole('button', { name: 'Send setLaunchFee' })).toBeDisabled();
  await fee.locator('#coin-launch-fee').fill('0.001');
  await fee.getByRole('button', { name: 'Send setLaunchFee' }).click();
  await expect(page.getByText('Mock: setLaunchFee sent')).toBeVisible();
  await expect(fee).toContainText('on-chain: 0.001 ETH');

  const privacy = panel.getByTestId('coin-private-launches');
  await expect(privacy.getByTestId('coin-private-state')).toContainText('On, through Inco’s wrapper factory');
  await privacy.getByRole('button', { name: 'Turn private launches off' }).click();
  await expect(page.getByText('Mock: Turn private launches off sent')).toBeVisible();
  await expect(privacy.getByTestId('coin-private-state')).toHaveText('Off: the wrapper factory is the zero address.');
  await privacy.getByRole('button', { name: 'Turn private launches on' }).click();
  await expect(privacy.getByTestId('coin-private-state')).toContainText('On, through Inco’s wrapper factory');

  const pairs = panel.getByTestId('coin-blocked-pairs');
  await expect(pairs).toContainText('1 of 457 blocked');
  await expect(pairs.getByTestId('coin-pair-row')).toHaveCount(1);
  await expect(pairs.getByTestId('coin-pair-row')).toContainText('cbDOGE');
  await pairs.locator('#coin-pair-search').fill('aapl');
  const match = pairs.getByTestId('coin-pair-matches').getByTestId('coin-pair-row').filter({ hasText: 'AAPLc' });
  await match.getByRole('button', { name: 'Block AAPLc' }).click();
  await expect(page.getByText('Mock: Block AAPLc sent')).toBeVisible();
  await expect(pairs).toContainText('2 of 457 blocked');
  await pairs.getByRole('button', { name: 'Unblock cbDOGE' }).click();
  await expect(pairs).toContainText('1 of 457 blocked');
});
