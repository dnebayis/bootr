import { expect, test, type Page } from '@playwright/test';

/**
 * Coins without an agent, switched on (playwright.plain.config.ts sets NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS), in mock mode:
 * the launch page's first choice, the form of the second choice up to a mock launch, the coin's page and the list.
 * Mock mode's terms are the deploy script's defaults (platform 30%, tax 1% to 5%, six recipients); no chain is read.
 */

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function openPlainForm(page: Page) {
  await page.goto('/launch?kind=plain');
  await expect(page.getByTestId('coin-launch-form')).toBeVisible();
}

test('the launch page asks first: with an agent or without, and the agent form is the one it always was', async ({ page }) => {
  await page.goto('/launch');
  const choice = page.getByTestId('launch-kind-choice');
  await expect(choice.getByRole('radio', { name: /With an agent/ })).toBeChecked();
  await expect(page.getByTestId('launch-summary')).toBeVisible();
  await expect(page.getByTestId('launch-subtitle')).toHaveText('One transaction: the coin, its pool, its agent treasury and a locked fee split.');
  await expect(page.getByLabel('Instructions')).toBeVisible();
  await expect(page.getByTestId('coin-launch-form')).toHaveCount(0);

  await choice.getByTestId('launch-kind-plain').click();
  await expect(page).toHaveURL(/\?kind=plain$/);
  await expect(page.getByTestId('coin-launch-form')).toBeVisible();
  await expect(page.getByTestId('launch-subtitle')).toHaveText('One transaction: the coin, its pool and its tax split.');
  // Nothing of an agent is on this form.
  await expect(page.getByLabel('Instructions')).toHaveCount(0);
  await expect(page.getByTestId('launch-summary')).toHaveCount(0);
  await expect(page.locator('#fuel')).toHaveCount(0);
  await expect(page.locator('#model')).toHaveCount(0);
  await expect(page.getByTestId('kind-cards')).toHaveCount(0);

  await choice.getByTestId('launch-kind-agent').click();
  await expect(page).not.toHaveURL(/kind=plain/);
  await expect(page.getByTestId('launch-summary')).toBeVisible();
});

test('token settings: the platform’s locked share and no agent share, the per-trade line, the tax bounds', async ({ page }) => {
  await openPlainForm(page);
  const tax = page.getByTestId('settings-tax');
  await expect(tax.getByTestId('allocation-platform')).toContainText('30%');
  await expect(tax.getByTestId('allocation-agent')).toHaveCount(0);
  await expect(tax.getByTestId('allocation-creator')).toContainText('70%');
  await expect(tax.getByTestId('per-trade')).toHaveText('Per trade: 0.5% protocol fee · 0.3% platform · 0.7% creator funds');
  await expect(tax).toContainText('Buys in the first 20 seconds pay a fee that falls from 99% to the tax; the extra goes to Bootr.');
  await page.locator('#buy-tax').fill('6');
  await expect(page.getByTestId('settings-problems')).toContainText('Buy tax must be 1% to 5%');
  await page.locator('#buy-tax').fill('2');
  await page.locator('#sell-tax').fill('3');
  await expect(tax.getByTestId('per-trade')).toContainText('Per buy:');
  await expect(tax.getByTestId('per-trade')).toContainText('Per sell:');
  await expect(page.getByTestId('summary-trading-tax')).toContainText('2.00% buy · 3.00% sell');
});

test('the pair picker: every pair with a dollar price at once, grouped with ETH first, searchable, keyboard-ready, and the dev buy follows the pair', async ({ page }) => {
  await openPlainForm(page);
  const picker = page.getByTestId('pair-picker');
  await expect(picker.getByTestId('pair-selected')).toContainText('ETH');
  await expect(picker.getByTestId('pair-group-main').getByRole('radio')).toHaveCount(2);
  await expect(picker.getByTestId('pair-group-main').getByRole('radio').first()).toBeChecked();
  // The whole open list, no inner scroll box: 12 crypto pairs (ETH and USDC among them) and 19 stock tokens.
  await expect(picker.getByTestId('pair-chip')).toHaveCount(31);
  await expect(picker.getByTestId('pair-group-crypto').getByTestId('pair-chip')).toHaveCount(10);
  await expect(picker.getByTestId('pair-group-stock').getByTestId('pair-chip')).toHaveCount(19);
  await expect(picker.getByTestId('pair-search')).toHaveAttribute('placeholder', 'Search 31 pairs by ticker, name or address');
  expect(await picker.getByTestId('pair-list').evaluate((el) => getComputedStyle(el).overflowY)).toBe('visible');
  await picker.getByTestId('pair-group-stock').getByTestId('pair-chip').last().scrollIntoViewIfNeeded();
  await expect(picker.getByTestId('pair-group-stock').getByTestId('pair-chip').last()).toBeVisible();
  await expect(picker.getByTestId('pair-chip').filter({ hasText: 'cbBTC' })).toHaveAttribute('title', 'cbBTC: Coinbase Wrapped BTC (cbBTC)');
  await expect(picker.locator('[data-selected="true"]')).toHaveCount(1);
  await expect(picker.locator('[data-selected="true"]')).toContainText('ETH');
  // A pair without a dollar price is not offered.
  await picker.getByTestId('pair-search').fill('bnkr');
  await expect(picker.getByTestId('pair-list')).toContainText('No pair matches “bnkr”.');
  await picker.getByTestId('pair-search').fill('');
  // Keyboard: the arrow keys move along the one radio group.
  await picker.getByRole('radio', { name: 'ETH, Ether (ETH)' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(picker.getByRole('radio', { name: 'USDC, USD Coin (USDC)' })).toBeChecked();
  await expect(picker.locator('[data-selected="true"]')).toContainText('USDC');
  await picker.getByRole('radio', { name: 'USDC, USD Coin (USDC)' }).press('ArrowLeft');
  await expect(picker.getByRole('radio', { name: 'ETH, Ether (ETH)' })).toBeChecked();
  await expect(page.getByTestId('devbuy-note')).toHaveText('Paid in ETH with the launch. The coins are sent to your wallet.');

  await picker.getByTestId('pair-search').fill('aapl');
  await expect(picker.getByTestId('pair-group-main')).toHaveCount(0);
  await picker.locator('label', { hasText: 'AAPLc' }).click();
  await expect(picker.getByRole('radio', { name: /AAPLc/ })).toBeChecked();
  await expect(picker.getByTestId('pair-selected')).toContainText('Apple Inc.');
  await expect(page.getByTestId('summary-paired-with')).toContainText('AAPLc');
  // A stock pair has no ETH route: the dev buy is paid in the paired token, after an approval.
  await expect(page.getByTestId('devbuy-note')).toContainText('Paid in AAPLc from your wallet, after you approve the launcher for exactly this amount.');
  await expect(page.getByTestId('devbuy-with')).toHaveCount(0);

  await picker.getByTestId('pair-search').fill('usdc');
  await picker.locator('label', { hasText: 'USD Coin' }).click();
  await expect(page.getByTestId('devbuy-with')).toBeVisible();
  await picker.getByTestId('pair-search').fill('zzzz-not-a-pair');
  await expect(picker.getByTestId('pair-list')).toContainText('No pair matches');
});

test('the Privacy switch: off by default, says what it does and what stays public, and the dividend sentence with dividends', async ({ page }) => {
  await openPlainForm(page);
  const privacy = page.getByTestId('coin-section-privacy');
  const toggle = page.getByRole('switch', { name: 'Privacy' });
  await expect(toggle).not.toBeChecked();
  await expect(page.getByTestId('summary-privacy')).toContainText('Off');
  await expect(privacy.getByTestId('privacy-what')).toHaveText('Holders can keep a private balance of this coin and send it privately: the amounts are hidden.');
  await expect(privacy.getByTestId('privacy-public')).toHaveText(
    'Wallet addresses, moving coins into or out of a private balance, and every trade in the pool stay public. Inco, the service that keeps the private balances, can see them.',
  );
  await expect(privacy.getByTestId('privacy-one-way')).toContainText('Once on, it cannot be switched off.');
  await expect(privacy.getByTestId('privacy-dividends')).toHaveCount(0);
  await expect(privacy).not.toContainText(/anonymous|untraceable|wrapper/i);

  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(page.getByTestId('summary-privacy')).toContainText('On');
  await page.locator('#dividends-pct').fill('20');
  await expect(privacy.getByTestId('privacy-dividends')).toHaveText('A holder earns no dividend on coins they keep private.');
});

test('a mock launch with privacy lands on the coin’s own page, and the coin is in the plain list', async ({ page }) => {
  await openPlainForm(page);
  const submit = page.getByTestId('coin-launch-submit');
  await expect(submit).toBeDisabled();
  await page.locator('#coin-name').fill('Tide Pool');
  await page.locator('#coin-symbol').fill('tpool');
  await expect(page.locator('#coin-symbol')).toHaveValue('TPOOL');
  await page.locator('#coin-description').fill('A coin for the tide pool.');
  await page.locator('#coin-website').fill('not a url');
  await expect(page.getByTestId('coin-launch-errors')).toContainText('Website must be an https URL.');
  await page.locator('#coin-website').fill('https://tidepool.example');
  await expect(page.getByTestId('coin-launch-errors')).toContainText('Upload an image.');
  await page.locator('#image-file').setInputFiles({ name: 'coin.png', mimeType: 'image/png', buffer: PNG });
  await page.getByRole('switch', { name: 'Privacy' }).click();
  await page.locator('#coin-devbuy').fill('0.01');
  await expect(page.getByTestId('summary-dev-buy-minimum')).toContainText('quote − 3%');
  await expect(submit).toBeEnabled();
  await submit.click();

  // The address is mined before anything else: it ends in bbbb.
  await expect(page).toHaveURL(/\/coin\/0x[0-9a-fA-F]{36}bbbb$/i, { timeout: 30_000 });
  const coin = page.getByTestId('coin-page');
  await expect(coin.getByRole('heading', { name: 'Tide Pool' })).toBeVisible();
  await expect(coin.getByTestId('privacy-mark').first()).toBeVisible();
  await expect(coin.getByTestId('coin-description')).toHaveText('A coin for the tide pool.');
  await expect(coin.getByTestId('coin-links').getByRole('link', { name: /Website/ })).toHaveAttribute('href', 'https://tidepool.example');
  await expect(coin.getByTestId('coin-privacy')).toHaveAttribute('data-enabled', 'true');
  await expect(coin.getByTestId('coin-kind')).toContainText('A coin without an agent');
  await expect(coin.getByTestId('coin-kind')).toContainText('trades against ETH');
  await expect(page.getByTestId('trade-panel')).toBeVisible();
  // No trade yet: the chart says so rather than failing.
  await expect(coin.getByTestId('coin-chart-empty')).toContainText('The chart starts with the first trade of $TPOOL.');

  await page.getByRole('link', { name: 'Tokens' }).first().click();
  await page.getByTestId('tab-plain').click();
  await expect(page.getByTestId('coins-grid').getByTestId('coin-card').first()).toContainText('Tide Pool');
});

test('the plain list: its own tab as a filter, with a mark and a filter for privacy', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('tab-plain').click();
  await expect(page).toHaveURL(/\?tab=plain$/);
  await expect(page.getByTestId('tab-plain')).toHaveAttribute('aria-current', 'page');
  const cards = page.getByTestId('coins-grid').getByTestId('coin-card');
  await expect(cards).toHaveCount(7);
  await expect(page.getByTestId('coins-grid').locator('[data-privacy="true"]')).toHaveCount(3);
  // The Plain coins tab lists nothing else, so its cards need no Plain coin mark.
  await expect(page.getByTestId('coins-grid').getByTestId('plain-mark')).toHaveCount(0);
  await expect(page.getByTestId('coins-grid').locator('[data-privacy="true"]').first().getByTestId('privacy-mark')).toBeVisible();
  // A pair with a Chainlink price shows dollars; a pair without one shows its figures in the paired token.
  await expect(cards.filter({ hasText: 'Sat Stack' })).toContainText('$46K');
  await expect(cards.filter({ hasText: 'Night Market' })).toContainText('BNKR');

  await page.getByRole('button', { name: 'With privacy' }).click();
  await expect(page).toHaveURL(/privacy=1/);
  await expect(cards).toHaveCount(3);
  await expect(page.getByTestId('coins-grid').locator('[data-privacy="false"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await expect(cards).toHaveCount(7);
});

test('a plain coin’s page: figures, the tax split, trading on its own pool, and the creator’s one-way privacy switch', async ({ page }) => {
  await page.goto('/?tab=plain');
  await page.getByTestId('coins-grid').getByTestId('coin-card').filter({ hasText: 'Harbor' }).click();
  await expect(page).toHaveURL(/\/coin\/0x[0-9a-f]{40}$/i);
  const coin = page.getByTestId('coin-page');
  await expect(coin.getByRole('heading', { name: 'Harbor' })).toBeVisible();
  await expect(coin.getByTestId('coin-stats')).toContainText('Market cap');
  await expect(coin.getByTestId('coin-tax')).toContainText('Holder dividends');
  await expect(coin.getByTestId('coin-tax')).toContainText('A sell pays 3%');
  await expect(coin.getByTestId('coin-recipients')).toContainText('Platform, locked');
  await expect(coin.getByTestId('coin-trades').locator('tbody tr')).toHaveCount(8);
  // The shared trade form, on this coin's pair: USDC, with ETH as a second way to pay.
  const trade = page.getByTestId('trade-panel');
  await expect(trade.getByTestId('trade-pay-with')).toContainText('USDC');
  await expect(trade.getByTestId('trade-fee')).toContainText('2.00%');
  await trade.locator('#trade-amount').fill('50');
  await expect(trade.getByTestId('trade-out')).not.toHaveText(/^0\s/);

  // Launched without privacy: mock mode's visitor is the creator, who gets the switch. It asks once, then it is on for good.
  const privacy = coin.getByTestId('coin-privacy');
  await expect(privacy).toHaveAttribute('data-enabled', 'false');
  await expect(coin.getByTestId('privacy-mark')).toHaveCount(0);
  await coin.getByTestId('coin-privacy-enable').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('It cannot be switched off again');
  await dialog.getByRole('button', { name: 'Switch it on' }).click();
  await expect(privacy).toHaveAttribute('data-enabled', 'true');
  await expect(coin.getByTestId('coin-privacy-enable')).toHaveCount(0);
  await expect(coin.getByTestId('privacy-mark').first()).toBeVisible();
  // Dividends are on for this coin, so the page says what privacy costs a holder.
  await expect(coin.getByTestId('coin-privacy-dividends')).toHaveText('A holder earns no dividend on coins they keep private.');

  // A stock-token pair with a Chainlink price: dollar figures at the pair's price now, and the trade form stays in AAPLc.
  await page.goto('/?tab=plain');
  await page.getByTestId('coins-grid').getByTestId('coin-card').filter({ hasText: 'Orchard' }).click();
  await expect(page.getByTestId('coin-feed-priced')).toHaveText('Dollar figures use AAPLc’s price now ($250) from Chainlink.');
  await expect(page.getByTestId('coin-price')).toHaveText(/^\$/);
  await expect(page.getByTestId('coin-stats')).toContainText('$');
  await expect(page.getByTestId('trade-pay-with')).toHaveCount(0);
  await expect(page.getByTestId('trade-panel')).toContainText('AAPLc');

  // A coin on a pair without a dollar price says so and shows the paired token.
  await page.goto('/?tab=plain');
  await page.getByTestId('coins-grid').getByTestId('coin-card').filter({ hasText: 'Night Market' }).click();
  await expect(page.getByTestId('coin-unpriced')).toContainText('BNKR has no dollar price on Bootr yet');
  await expect(page.getByTestId('coin-price')).toContainText('BNKR');
});

test('a plain coin’s chart: candles from its trades, with the candle width and the unit to choose', async ({ page }) => {
  await page.goto('/?tab=plain');
  await page.getByTestId('coins-grid').getByTestId('coin-card').filter({ hasText: 'Sat Stack' }).click();
  const chart = page.getByTestId('coin-chart');
  await expect(chart.getByTestId('coin-chart-svg')).toBeVisible();
  await expect(chart.getByTestId('coin-candle').first()).toBeVisible();
  await expect(chart.getByRole('group', { name: 'Candle width' }).getByRole('button', { name: '15m' })).toHaveAttribute('aria-pressed', 'true');
  await expect(chart.getByTestId('coin-chart-note')).toContainText('Dollar prices use cbBTC’s price now.');
  await expect(chart.getByTestId('coin-chart-ohlc')).toContainText('$');
  await chart.getByRole('group', { name: 'Price in' }).getByRole('button', { name: 'cbBTC' }).click();
  await expect(chart.getByTestId('coin-chart-ohlc')).not.toContainText('$');
  await expect(chart.getByTestId('coin-chart-note')).toContainText('cbBTC');
  const at15m = await chart.getByTestId('coin-candle').count();
  await chart.getByRole('group', { name: 'Candle width' }).getByRole('button', { name: '1D' }).click();
  await expect(chart.getByRole('group', { name: 'Candle width' }).getByRole('button', { name: '1D' })).toHaveAttribute('aria-pressed', 'true');
  // Eight trades over about four hours: one daily candle, or two across midnight UTC.
  await expect(async () => expect(await chart.getByTestId('coin-candle').count()).toBeLessThanOrEqual(Math.min(2, at15m))).toPass();
});

/** Loads every page of the home grid (the sentinel loads as the page scrolls; the button is there too). */
async function loadAll(page: Page) {
  const end = page.getByText(/^\d+ coins?$/);
  const more = page.getByRole('button', { name: 'Load more' });
  await expect(page.locator('ul li a').first()).toBeVisible();
  for (let i = 0; i < 40; i++) {
    if (await end.isVisible()) return;
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    if (await more.isVisible()) await more.click({ timeout: 1000 }).catch(() => undefined);
    await page.waitForTimeout(250);
  }
  await expect(end).toBeVisible();
}

/**
 * Every card of the grid in order, as `[kind, name, has the Plain coin mark]`. A long grid renders only the rows on
 * screen, so the page is scrolled down step by step and each card is taken once.
 */
async function allCards(page: Page) {
  const seen = new Map<string, [string, string, boolean]>();
  await page.evaluate(() => window.scrollTo(0, 0));
  for (let i = 0; i < 80; i++) {
    const rows = await page.locator('ul li a[href^="/token/"], ul li a[href^="/coin/"]').evaluateAll((els) =>
      els.map((el) => [el.getAttribute('href') ?? '', el.getAttribute('href')?.startsWith('/coin/') ? 'plain' : 'agent', el.querySelector('.truncate')?.textContent ?? '', !!el.querySelector('[data-testid="plain-mark"]')] as const),
    );
    for (const [href, kind, name, mark] of rows) if (!seen.has(href)) seen.set(href, [kind, name, mark]);
    const done = await page.evaluate(() => window.scrollY + window.innerHeight >= document.body.scrollHeight - 2);
    if (done) break;
    await page.evaluate(() => window.scrollBy(0, Math.floor(window.innerHeight * 0.6)));
    await page.waitForTimeout(60);
  }
  return [...seen.values()];
}

test('the home lists: plain coins next to agent coins in Newest, Trending and Market cap, with a Plain coin mark and dollars compared with dollars', async ({ page }) => {
  await page.goto('/?tab=mcap');
  await loadAll(page);
  const cards = await allCards(page);
  const plain = cards.filter(([kind]) => kind === 'plain');
  expect(plain.map(([, name]) => name).sort()).toEqual(['Field Notes', 'Harbor', 'Low Tide', 'Night Market', 'Orchard', 'Quiet Ledger', 'Sat Stack']);
  expect(plain.every(([, , mark]) => mark)).toBe(true);
  expect(cards.filter(([kind]) => kind === 'agent').length).toBeGreaterThan(0);
  const names = cards.map(([, name]) => name);
  // Sat Stack is paired with cbBTC ($46,000 at cbBTC's price), Field Notes with USDC ($27,800): dollars against dollars.
  expect(names.indexOf('Sat Stack')).toBeLessThan(names.indexOf('Field Notes'));
  expect(names.indexOf('Orchard')).toBeLessThan(names.indexOf('Harbor'));
  // A coin on a pair without a dollar price has no dollar market cap: it comes last.
  expect(names[names.length - 1]).toBe('Night Market');

  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Newest', exact: true })).toHaveAttribute('aria-current', 'page');
  await loadAll(page);
  expect((await allCards(page)).filter(([kind]) => kind === 'plain')).toHaveLength(7);

  await page.goto('/?tab=trending');
  await expect(page.getByTestId('trending-note')).toBeVisible();
  await loadAll(page);
  // Coins traded in the window: Low Tide and Orchard among them; Quiet Ledger last traded days ago.
  const trending = (await allCards(page)).filter(([kind]) => kind === 'plain').map(([, name]) => name);
  expect(trending).toContain('Low Tide');
  expect(trending).not.toContain('Quiet Ledger');

  // Graduation and awake agents are about agent coins only.
  await page.getByRole('link', { name: 'Graduated', exact: true }).click();
  await expect(page.locator('a[href^="/token/"]').first()).toBeVisible();
  await expect(page.getByTestId('coin-card')).toHaveCount(0);
  await page.getByRole('link', { name: 'Active', exact: true }).click();
  await expect(page.locator('a[href^="/token/"]').first()).toBeVisible();
  await expect(page.getByTestId('coin-card')).toHaveCount(0);

  // A plain coin's card opens its own page.
  await page.goto('/?tab=mcap');
  await page.getByTestId('coin-card').filter({ hasText: 'Quiet Ledger' }).click();
  await expect(page).toHaveURL(/\/coin\/0x[0-9a-f]{40}$/i);
  await expect(page.getByTestId('coin-page')).toBeVisible();
});

test('search finds plain coins next to agent coins and opens their own page', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Search tokens' });
  await palette.getByRole('combobox').fill('harbor');
  const hit = palette.getByTestId('search-plain-coin');
  await expect(hit).toHaveCount(1);
  await expect(hit).toContainText('Harbor');
  await expect(hit.getByTestId('plain-mark')).toBeVisible();
  await hit.click();
  await expect(page).toHaveURL(/\/coin\/0x[0-9a-f]{40}$/i);
  await expect(page.getByTestId('coin-page').getByRole('heading', { name: 'Harbor' })).toBeVisible();
});
