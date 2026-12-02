import { expect, test, type Page } from '@playwright/test';
import { fakeInjectedWallet } from '../e2e/fake-wallet';

/**
 * A holder's private balance, in mock mode (fake balances and confirmations, lib/coins/private/mock.ts): reading it,
 * Keep private, Take out with the wait for Inco's signers, Send privately, Inco slow, down or paused, a refused
 * recipient, the dividend line, and the wallet page with its link in the account menu. Every mock account starts with
 * 20,000 QLED kept private and a private send each way.
 */

const QLED = '/coin/0x3660612c2783162b4dc15e9dbaa460e79fcbbbbb';
const HRBR = '/coin/0xcc2ea48cdc6e34f4e73094c74b269778841cbbbb';
const REFUSED = '0x000000000000000000000000000000000000B10c';
const FRIEND = '0x1234567890123456789012345678901234567890';

async function connect(page: Page) {
  await page.getByTestId('private-connect').getByRole('button', { name: 'Connect wallet' }).click();
  await page.getByRole('menuitem', { name: /Browser wallet/ }).click();
  await expect(page.getByTestId('private-balance')).toBeVisible();
}

async function openCoin(page: Page, url = QLED, inco?: 'slow' | 'down' | 'paused') {
  await fakeInjectedWallet(page);
  if (inco) await page.addInitScript((mode) => localStorage.setItem('bootr:mock-inco', mode), inco);
  await page.goto(url);
  const actions = page.getByTestId('private-actions');
  await expect(actions).toBeVisible();
  await expect(actions.getByTestId('private-experiment')).toHaveText('Private balances are an experiment.');
  await expect(actions.getByTestId('private-mock')).toHaveText('Mock mode: the balances and confirmations here are fake.');
  await connect(page);
  return actions;
}

test('the private balance stays hidden until asked, then shows after one signature', async ({ page }) => {
  const actions = await openCoin(page);
  await expect(actions.getByTestId('private-balance')).toHaveText('Hidden');
  await expect(actions).toContainText('Inco, the service that keeps private balances, can see it too.');
  await actions.getByTestId('private-balance-show').click();
  await expect(actions.getByTestId('private-balance')).toHaveText('20,000 $QLED');
});

test('Keep private: the public part first, the approval, the move, and the totals follow', async ({ page }) => {
  const actions = await openCoin(page);
  await actions.getByTestId('private-balance-show').click();
  await expect(actions.getByTestId('private-balance')).toHaveText('20,000 $QLED');
  const form = actions.getByTestId('private-form-wrap');
  await expect(form).toContainText('The amount you move in is public on chain.');
  await expect(form).toContainText('In your wallet: 975,000 $QLED');
  // QLED pays no dividends: no dividend line.
  await expect(form.getByTestId('private-wrap-dividends')).toHaveCount(0);
  await form.locator('#private-wrap-amount').fill('2000000');
  await expect(form).toContainText('Your wallet holds 975,000 $QLED.');
  await expect(form.getByTestId('private-wrap-submit')).toBeDisabled();
  await form.locator('#private-wrap-amount').fill('100');
  await form.getByTestId('private-wrap-submit').click();
  // The approval comes first: two steps, each named on the button while it runs.
  await expect(form.getByTestId('private-wrap-submit')).toHaveText(/^Step [12] of 2: /);
  await expect(form.getByTestId('private-wrap-done')).toHaveText('100 $QLED moved into your private balance.');
  await expect(actions.getByTestId('private-balance')).toHaveText('20,100 $QLED');
  await expect(form).toContainText('In your wallet: 974,900 $QLED');
});

test('Take out: the wait for Inco’s signers, then the chain; more than the private balance is refused before anything is sent', async ({ page }) => {
  const actions = await openCoin(page);
  await actions.getByRole('tab', { name: 'Take out' }).click();
  const form = actions.getByTestId('private-form-unwrap');
  await expect(form).toContainText('The amount you take out is public on chain.');
  await expect(form).toContainText('Inco’s signers check your private balance before your wallet is asked.');
  await form.locator('#private-unwrap-amount').fill('50');
  await form.getByTestId('private-unwrap-submit').click();
  await expect(form.getByTestId('private-unwrap-step')).toHaveText(/Sign in your wallet so Inco can read your private balance|Waiting for Inco’s signers/);
  await expect(form.getByTestId('private-unwrap-step')).toHaveText('Waiting for Inco’s signers to check your private balance…');
  await expect(form.getByTestId('private-unwrap-done')).toHaveText('50 $QLED taken out to your wallet.');

  // Before the balance is shown, Inco's signers have the last word.
  await form.locator('#private-unwrap-amount').fill('999999');
  await form.getByTestId('private-unwrap-submit').click();
  await expect(form.getByTestId('private-unwrap-error')).toHaveText('Your private balance is lower than that amount. Nothing was sent.');

  // Once it is shown, the form says so itself.
  await actions.getByTestId('private-balance-show').click();
  await expect(actions.getByTestId('private-balance')).toHaveText('19,950 $QLED');
  await expect(form).toContainText('Private balance: 19,950 $QLED');
  await form.locator('#private-unwrap-amount').fill('20000');
  await expect(form).toContainText('Your private balance is 19,950 $QLED.');
  await expect(form.getByTestId('private-unwrap-submit')).toBeDisabled();
});

test('Send privately: what stays public, Inco’s fee, and a recipient Inco refuses', async ({ page }) => {
  const actions = await openCoin(page);
  await actions.getByRole('tab', { name: 'Send privately' }).click();
  const form = actions.getByTestId('private-form-send');
  await expect(form).toContainText('The amount stays hidden. Your address and the recipient’s are public.');
  await expect(form.getByTestId('private-send-fee')).toHaveText('Inco’s fee for hiding the amount: 0.000001 ETH, plus the network fee.');
  await form.locator('#private-send-to').fill('0x1234');
  await expect(form).toContainText('Enter a wallet address that starts with 0x.');
  await form.locator('#private-send-to').fill(FRIEND);
  await form.locator('#private-send-amount').fill('10');
  await form.getByTestId('private-send-submit').click();
  await expect(form.getByTestId('private-send-done')).toHaveText('10 $QLED sent privately to 0x1234…7890.');

  await form.locator('#private-send-to').fill(REFUSED);
  await form.getByTestId('private-send-submit').click();
  await expect(form.getByTestId('private-send-error')).toHaveText('Inco refuses the recipient’s address, so it cannot receive a private balance. Nothing was sent.');
});

test('Inco slow: the page says so and keeps waiting until it is done', async ({ page }) => {
  const actions = await openCoin(page, QLED, 'slow');
  await actions.getByRole('tab', { name: 'Take out' }).click();
  const form = actions.getByTestId('private-form-unwrap');
  await form.locator('#private-unwrap-amount').fill('1');
  await form.getByTestId('private-unwrap-submit').click();
  await expect(form.getByTestId('private-unwrap-step')).toHaveText('Inco’s service is slow to answer. Nothing has left your private balance yet. Keep this page open: your wallet asks once they answer.');
  await expect(form.getByTestId('private-unwrap-done')).toHaveText('1 $QLED taken out to your wallet.');
});

test('Inco down: Take out and the balance stop with a plain sentence, never a finished state', async ({ page }) => {
  const actions = await openCoin(page, QLED, 'down');
  await actions.getByTestId('private-balance-show').click();
  await expect(actions.getByTestId('private-balance-error')).toHaveText('Inco’s service did not answer. Try again in a few minutes.');
  await actions.getByRole('tab', { name: 'Take out' }).click();
  const form = actions.getByTestId('private-form-unwrap');
  await form.locator('#private-unwrap-amount').fill('1');
  await form.getByTestId('private-unwrap-submit').click();
  await expect(form.getByTestId('private-unwrap-error')).toHaveText('Inco’s service did not answer. Try again in a few minutes. Nothing was sent.');
  await expect(form.getByTestId('private-unwrap-done')).toHaveCount(0);
});

test('Inco paused: the page says so and nothing can be sent', async ({ page }) => {
  const actions = await openCoin(page, QLED, 'paused');
  await expect(actions.getByTestId('private-paused')).toHaveText('Inco has paused private balances. Nothing can move in, out or between wallets until it resumes.');
  await actions.locator('#private-wrap-amount').fill('1');
  await expect(actions.getByTestId('private-wrap-submit')).toBeDisabled();
});

test('a coin with dividends says, next to Keep private, that coins kept private earn none', async ({ page }) => {
  await fakeInjectedWallet(page);
  await page.goto(HRBR);
  // Mock mode treats everyone as the creator: switch privacy on first.
  await page.getByTestId('coin-privacy-enable').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Switch it on' }).click();
  const actions = page.getByTestId('private-actions');
  await expect(actions).toBeVisible();
  await connect(page);
  await expect(actions.getByTestId('private-wrap-dividends')).toHaveText('A holder earns no dividend on coins they keep private.');
});

test('the wallet page: public totals, the history with hidden amounts, and the owner’s private balances on request', async ({ page }) => {
  await fakeInjectedWallet(page);
  await page.goto('/wallet');
  await expect(page.getByTestId('wallet-connect')).toContainText('Connect a wallet to see its private balances.');
  await page.getByTestId('wallet-connect').getByRole('button', { name: 'Connect wallet' }).click();
  await page.getByRole('menuitem', { name: /Browser wallet/ }).click();
  const wallet = page.getByTestId('wallet-page');
  await expect(wallet).toHaveAttribute('data-own', 'true');
  await expect(wallet.getByTestId('wallet-experiment')).toContainText('Private balances are an experiment.');
  const coin = wallet.getByTestId('wallet-coin').filter({ hasText: 'QLED' });
  await expect(coin.getByTestId('wallet-moved-in')).toHaveText('25,000 $QLED');
  await expect(coin.getByTestId('wallet-sends')).toHaveText('1 sent · 0 received');
  await expect(wallet.getByTestId('wallet-history-row').filter({ hasText: 'Kept private' }).getByTestId('wallet-history-amount')).toHaveText('25,000 $QLED');
  await expect(wallet.getByTestId('wallet-history-row').filter({ hasText: 'Sent privately to' }).getByTestId('wallet-history-amount')).toHaveText('hidden');
  await expect(wallet.getByTestId('wallet-history-row').filter({ hasText: 'Received privately from' }).getByTestId('wallet-history-amount')).toHaveText('hidden');
  await wallet.getByTestId('wallet-show-all').click();
  await expect(coin.getByTestId('wallet-private')).toHaveText('20,000 $QLED');
  await expect(wallet.getByTestId('wallet-coin').filter({ hasText: 'NOTE' }).getByTestId('wallet-private')).toHaveText('1,500 $NOTE');

  // Another address: the same public record, no private balance to show.
  await page.goto(`/wallet/${FRIEND}`);
  await expect(page.getByTestId('wallet-page')).toHaveAttribute('data-own', 'false');
  await expect(page.getByTestId('wallet-show-all')).toHaveCount(0);
  await expect(page.getByTestId('wallet-private-show')).toHaveCount(0);
  await expect(page.getByTestId('wallet-coin').first()).toBeVisible();
});

test('the account menu links to the wallet page', async ({ page }) => {
  await fakeInjectedWallet(page);
  await page.goto(QLED);
  await connect(page);
  await page.getByRole('banner').getByRole('button', { name: /0x0000…2e01/ }).click();
  await page.getByTestId('menu-private-balances').click();
  await expect(page).toHaveURL(/\/wallet$/);
  await expect(page.getByTestId('wallet-page')).toBeVisible();
});
