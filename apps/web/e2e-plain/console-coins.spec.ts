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

test('launch factory: roles, the tax policy read-only, Accept ownership, and the start-tick mirror with the pair over the cap', async ({ page, context, baseURL }) => {
  await openConsole(page, context, baseURL);
  const panel = page.getByTestId('launch-factory-panel');
  await expect(panel).toBeVisible();
  const order = await page.locator('section h2').allTextContents();
  expect(order.indexOf('Launch factory')).toBe(order.indexOf('Coin launcher') + 1);

  await expect(panel.getByTestId('factory-launches')).toHaveText('Enabled');
  await expect(panel.getByTestId('factory-tax-policy')).toContainText('1% to 10%');
  await expect(panel.getByTestId('factory-tax-policy')).toContainText('99%, falling over 20 s');
  await expect(panel.getByTestId('factory-pending-owner')).toHaveText('0x0000…e2e1');
  // The one write to the factory; no other owner control is on the page.
  await expect(panel.getByRole('button')).toHaveText(['Accept ownership', 'Compare again']);
  await panel.getByRole('button', { name: 'Accept ownership' }).click();
  await expect(page.getByText('Mock: Accept ownership sent')).toBeVisible();
  await expect(panel.getByTestId('factory-owner')).toHaveText('0x0000…e2e1');
  await expect(panel.getByTestId('factory-pending-owner')).toHaveText('None');
  await expect(panel.getByRole('button', { name: 'Accept ownership' })).toHaveCount(0);

  const mirror = panel.getByTestId('start-tick-mirror');
  await expect(mirror.getByTestId('start-tick-headline')).toHaveText(/^Last run 1[12] min ago\.$/);
  const facts = mirror.getByTestId('start-tick-facts');
  await expect(facts).toContainText('Pairs compared457 (452 already equal)');
  await expect(facts).toContainText('Updates sent3 of 3');
  await expect(facts).toContainText('Skipped, over the cap1');
  await expect(facts).toContainText('Unlisted on the source1');
  await expect(facts).toContainText('Last change seen on the source2 days ago');
  await expect(mirror.getByTestId('start-tick-compared')).toHaveText('457 pairs compared, 4 differ.');
  const gaps = mirror.getByTestId('start-tick-gaps');
  await expect(gaps.locator('tbody tr')).toHaveCount(1);
  await expect(gaps).toContainText('AAPLc');
  await expect(gaps).toContainText('3,600 ticks');
});

test('platform fees from coins without an agent: the escrow’s balances per asset with Withdraw, and the indexer’s totals', async ({ page, context, baseURL }) => {
  await openConsole(page, context, baseURL);
  const panel = page.getByTestId('coin-platform-fees');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('claimFor(recipient, asset)');
  // Mock mode's platform recipient is also the factory's protocol fee recipient: one entry, both roles.
  const recipient = panel.getByTestId('coin-share-recipient');
  await expect(recipient).toHaveCount(1);
  await expect(recipient).toContainText('platform share, protocol share');
  await expect(recipient.getByTestId('coin-share-eth')).toContainText('0.315 ETH');
  await expect(recipient.getByTestId('coin-share-usdc')).toContainText('126.4 USDC');
  await expect(recipient.getByTestId('coin-share-cbbtc')).toContainText('0.00042 cbBTC');
  await expect(recipient.getByTestId('coin-share-aaplc')).toContainText('0.75 AAPLc');

  await recipient.getByTestId('coin-share-eth').getByRole('button', { name: 'Withdraw ETH' }).click();
  await expect(page.getByText('Mock: Withdraw ETH to 0x0000…b007 sent')).toBeVisible();
  await expect(recipient.getByTestId('coin-share-eth')).toContainText('0 ETH');
  await expect(recipient.getByTestId('coin-share-eth').getByRole('button', { name: 'Withdraw ETH' })).toBeDisabled();
  await expect(recipient.getByTestId('coin-share-usdc')).toContainText('126.4 USDC');

  const totals = panel.getByTestId('coin-share-totals');
  await expect(totals).toContainText('Credited, platform share$');
  await expect(totals).toContainText('Credited, protocol share$');
  await expect(totals).toContainText('Coins7');
});

test('the agent coins’ console panels are where they were, and the new panels sit after the launcher panels', async ({ page, context, baseURL }) => {
  await openConsole(page, context, baseURL);
  const order = await page.locator('section h2').allTextContents();
  expect(order.slice(0, 5)).toEqual(['Launcher defaults', 'Launch fee', 'Coin launcher', 'Launch factory', 'Platform fees from coins without an agent']);
  expect(order).toContain('Platform fees');
});
