/**
 * The indexer's answers held against what happened on the local fork (scripts/local-fork/README.md at the repository
 * root). The scenario wrote down every coin, trade, credit, payout, wrap and edit as the chain itself reported them
 * (`scenario.json`); this program reads the same things back from a running indexer, through its REST routes and its
 * GraphQL, and compares them one by one. It never reads the indexer's database.
 *
 *   LOCAL_FORK_DIR=<dir> INDEXER_URL=http://127.0.0.1:42169 tsx scripts/local-fork-check.ts
 *
 *   INDEXER_URL            the indexer to check (a local one: anything else is refused)
 *   LOCAL_FORK_LABEL       a name for this indexer in the report (`live`, `backfill`)
 *   INDEXER_OTHER_URL      a second indexer of the same fork and settings: every answer must be the same from both
 *   INDEXER_BASELINE_URL   an indexer of the same fork WITHOUT the coin launcher settings: every route and table that
 *                          existed before this path must answer the same from both
 *   LOCAL_FORK_RPC_URL     the local node, for the ETH/USD the fork's Chainlink feed gives
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http, parseAbi } from 'viem';

// ------------------------------------------------------------------ the scenario's record

type Big = string;
interface Credit {
  logIndex: number;
  kind: string;
  slot: number | null;
  recipient: string;
  asset: string;
  amount: Big;
}
interface Trade {
  label: string;
  tx: string;
  block: Big;
  timestamp: Big;
  trader: string;
  side: 'buy' | 'sell';
  amountToken: Big;
  amountPaired: Big;
  feeQuote: Big;
  feeToken: Big;
  swapLogIndex: number;
  sqrtPriceX96: Big;
  tick: number;
  liquidity: Big;
  credits: Credit[];
}
interface Coin {
  key: string;
  token: string;
  creator: string;
  text: { name: string; symbol: string; image: string; metadata: string; context: string };
  settings: { quoteToken: string; buyTaxBps: number; sellTaxBps: number; burnBps: number; dividendBps: number; minDividendHolding: Big; antiSnipe: boolean; metadataEditable: boolean; privacy: boolean };
  quoteSymbol: string;
  quoteDecimals: number;
  priced: boolean;
  poolId: string;
  coinIsToken0: boolean;
  tickSpacing: number;
  startingTick: number;
  position: { tickLower: number; tickUpper: number; liquidity: Big };
  platformShareBps: number;
  platformRecipient: string;
  protocolRecipient: string;
  slots: { slot: number; recipient: string; admin: string; weightBps: number; kind: string }[];
  launchTx: string;
  launchBlock: Big;
  launchedAt: Big;
  launchFeeWei: Big;
  dividendContract: string | null;
  trades: Trade[];
  totalSupply: Big;
  holders: number;
  balances: Record<string, Big>;
  deadBalance: Big;
  burnedTotal: Big;
  metadataEditable: boolean;
  metadataLocked: boolean;
  metadataUpdatedAt: Big | null;
  totals: { tradeCount: number; volumeQuote: Big; feesQuote: Big; burnCredited: Big };
  buyRates: { quoteRate: Big; burnRate: Big; protocolRate: Big; creatorRate: Big; dividendRate: Big };
  privacy: null | { wrapper: string; vault: string; atLaunch: boolean; created: boolean; tx: string; enabledAt: Big; wrappedTotal: Big; wraps: number; unwraps: number; privateTransfers: number; vaultBalance: Big };
}
interface Activity {
  coin: string;
  kind: 'wrap' | 'unwrap' | 'transfer';
  account: string;
  counterparty: string;
  amount: Big | null;
  handle: string | null;
  tx: string;
  logIndex: number;
  indexed: boolean;
}
interface Claim {
  label: string;
  tx: string;
  logIndex: number;
  block: Big;
  recipient: string;
  asset: string;
  destination: string;
  amount: Big;
}
interface Scenario {
  headBlock: Big;
  launcher: string;
  treasury: string;
  accounts: Record<string, string>;
  coins: Coin[];
  activity: Activity[];
  claims: Claim[];
  slotUpdates: { coin: string; slot: number; field: string; from: string; to: string; tx: string }[];
  quoteBlocks: { quote: string; blocked: boolean; tx: string }[];
  /** Two buys whose blocks the node replaced after the following indexer had taken them (null: the step was left out). */
  reorg: null | { depth: number; block: Big; was: string[]; is: string; txs: string[] };
}

// ------------------------------------------------------------------ plumbing

const need = (name: string) => {
  const v = (process.env[name] ?? '').trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const localUrl = (name: string, url: string) => {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`${name} is not on this machine: the check reads local indexers and the local node only`);
  return url.replace(/\/$/, '');
};

type Outcome = 'passed' | 'failed';
const results: { item: string; outcome: Outcome; proof: string }[] = [];
const label = (process.env.LOCAL_FORK_LABEL ?? 'indexer').trim();
function check(item: string, ok: boolean, proof: string) {
  results.push({ item: `${label}: ${item}`, outcome: ok ? 'passed' : 'failed', proof });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}: ${item}: ${proof}`);
}

/** Compare field by field and say which ones differ. */
function fields(item: string, got: Record<string, unknown>, want: Record<string, unknown>, proof: string) {
  const norm = (v: unknown) => (typeof v === 'bigint' ? v.toString() : typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v) ? v.toLowerCase() : v);
  const wrong = Object.keys(want).filter((k) => JSON.stringify(norm(got[k])) !== JSON.stringify(norm(want[k])));
  check(item, wrong.length === 0, wrong.length === 0 ? proof : wrong.map((k) => `${k}: indexer ${JSON.stringify(got[k])}, chain ${JSON.stringify(norm(want[k]))}`).join('; '));
}

async function get(base: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function gql<T>(base: string, query: string): Promise<T> {
  const res = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
  const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
  if (!res.ok || json.errors?.length || !json.data) throw new Error(`GraphQL ${res.status}: ${JSON.stringify(json.errors ?? json).slice(0, 400)}`);
  return json.data;
}

/** Every row of a GraphQL list (pages of 1000). */
async function rows<T>(base: string, field: string, where: string, selection: string): Promise<T[]> {
  const out: T[] = [];
  let after: string | null = null;
  for (;;) {
    const args: string = [`limit: 1000`, where ? `where: ${where}` : '', after ? `after: ${JSON.stringify(after)}` : ''].filter(Boolean).join(', ');
    type Page = { items: T[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } };
    const data: Record<string, Page> = await gql<Record<string, Page>>(base, `{ ${field}(${args}) { items { ${selection} } pageInfo { endCursor hasNextPage } } }`);
    const page: Page = data[field]!;
    out.push(...page.items);
    if (!page.pageInfo.hasNextPage) return out;
    after = page.pageInfo.endCursor;
  }
}

const usd = (v: number) => Math.round(v * 1e6) / 1e6;
const units = (amount: bigint, decimals: number) => Number(amount / 10n ** BigInt(decimals)) + Number(amount % 10n ** BigInt(decimals)) / Number(10n ** BigInt(decimals));
/** Equal as money: to a millionth of a dollar per rounding step, or one part in a million. */
const near = (a: number, b: number, steps = 1) => Math.abs(a - b) <= Math.max(2e-6 * steps, Math.abs(b) * 1e-6);
const sum = (list: readonly bigint[]) => list.reduce((n, x) => n + x, 0n);
const by = <T>(key: (x: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

async function waitFor(base: string, head: bigint, name: string) {
  const deadline = Date.now() + 240_000;
  let at = 0n;
  for (;;) {
    try {
      const ready = await fetch(`${base}/ready`);
      const status = (await (await fetch(`${base}/status`)).json()) as Record<string, { block?: { number?: number } }>;
      at = BigInt(Object.values(status)[0]?.block?.number ?? 0);
      if (ready.status === 200 && at >= head) return at;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`${name} did not reach block ${head} in four minutes (it is at ${at})`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// ------------------------------------------------------------------ one indexer against the chain's record

const COIN_ROW = `id chainId launcher name symbol image metadata context creator poolId hook feeEscrow pairedToken pairedSymbol pairedDecimals pairedPriced coinIsToken0 tickSpacing startingTick tickLower tickUpper buyTaxBps sellTaxBps burnShareBps dividendShareBps platformShareBps protocolBps platformBps creatorBps rewardsBps burnBps dividendBps protocolRecipient platformRecipient minDividendHolding dividendContract antiSnipe metadataEditable metadataLocked metadataUpdatedAt launchFeeWei launchedAt launchBlock launchTx launchLogIndex totalSupply sqrtPriceX96 tick poolLiquidity positionLiquidity priceWeth priceQuote priceUsd marketCapUsd liquidityUsd volume24hUsd volume7dUsd fees24hUsd change24hPct trades24h tradeCount volumeTotalUsd volumeTotalQuote feesTotalUsd feesTotalQuote feesProtocolUsd dividendsTotalUsd dividendsRedirectedUsd burnCreditedTotal burnedTotal deadBalance lastTradeAt holders privacy privacyWrapper privacyVault privacyEnabledAt privacyAtLaunch privacyTx wrappedTotal wraps unwraps privateTransfers`;
const TRADE_ROW = `id coin trader sender side amountToken amountPaired priceQuote priceUsd valueUsd feeQuote feeToken feeUsd timestamp blockNumber logIndex txHash`;
const CREDIT_ROW = `id coin poolId kind slot recipient asset amount amountUsd tradeId timestamp blockNumber logIndex txHash`;
const BALANCE_ROW = `id recipient asset coin kind credited claimed outstanding creditedUsd claimedUsd`;
const CLAIM_ROW = `id coin recipient destination kind asset amount amountUsd timestamp blockNumber logIndex txHash`;
const ACTIVITY_ROW = `id coin wrapper kind account counterparty amount handle disclosed txFrom timestamp blockNumber logIndex txHash`;
const ACCOUNT_ROW = `id coin account wrappedIn unwrappedOut wraps unwraps transfersOut transfersIn firstAt lastAt`;

type Row = Record<string, unknown>;

async function verify(base: string, s: Scenario, ethUsd: number) {
  const coinsByToken = new Map(s.coins.map((c) => [c.token, c]));
  const perQuote = (c: Coin) => (c.quoteSymbol === 'ETH' ? ethUsd : c.quoteSymbol === 'USDC' ? 1 : 0);
  const quoteUsd = (c: Coin, amount: bigint) => usd(units(amount, c.quoteDecimals) * perQuote(c));

  // ---- the list, its filters and sorts
  const list = async (query: string) => ((await get(base, `/coins/list${query}`)).body.items as Row[] | undefined) ?? [];
  const all = await list('');
  const ids = (items: Row[]) => items.map((x) => String(x.id)).sort();
  const want = (pick: (c: Coin) => boolean) => s.coins.filter(pick).map((c) => c.token).sort();
  check('GET /coins/list has every coin and nothing else', JSON.stringify(ids(all)) === JSON.stringify(want(() => true)), `${all.length} coins`);
  const withPrivacy = await list('?privacy=true');
  const without = await list('?privacy=false');
  check('GET /coins/list?privacy=', JSON.stringify(ids(withPrivacy)) === JSON.stringify(want((c) => !!c.privacy)) && JSON.stringify(ids(without)) === JSON.stringify(want((c) => !c.privacy)), `${withPrivacy.length} with a private version, ${without.length} plain`);
  const usdc = s.coins.find((c) => c.quoteSymbol === 'USDC')!;
  const second = s.accounts.secondCreator!;
  const paired = await list(`?paired=${usdc.settings.quoteToken}`);
  const native = await list('?paired=0x0000000000000000000000000000000000000000');
  const bySecond = await list(`?creator=${second}`);
  check(
    'GET /coins/list?paired= and ?creator=',
    JSON.stringify(ids(paired)) === JSON.stringify(want((c) => c.quoteSymbol === 'USDC')) && JSON.stringify(ids(native)) === JSON.stringify(want((c) => c.quoteSymbol === 'ETH')) && JSON.stringify(ids(bySecond)) === JSON.stringify(want((c) => c.creator === second)),
    `${paired.length} on USDC, ${native.length} on ETH, ${bySecond.length} by the second creator`,
  );
  const launched = await list('?sort=launched');
  const launchedOrder = [...s.coins].sort((a, b) => Number(BigInt(b.launchedAt) - BigInt(a.launchedAt)) || (a.token < b.token ? 1 : -1)).map((c) => c.token);
  const middle = s.coins[3]!;
  const window = await list(`?from=${middle.launchedAt}&to=${middle.launchedAt}`);
  const pageOne = await get(base, '/coins/list?sort=launched&limit=3');
  const pageTwo = await get(base, `/coins/list?sort=launched&limit=3&after=${(pageOne.body.pageInfo as { endCursor: string }).endCursor}`);
  check(
    'GET /coins/list sort, time window and paging',
    JSON.stringify(launched.map((x) => x.id)) === JSON.stringify(launchedOrder) &&
      JSON.stringify(ids(window)) === JSON.stringify(want((c) => c.launchedAt === middle.launchedAt)) &&
      JSON.stringify([...(pageOne.body.items as Row[]), ...(pageTwo.body.items as Row[])].map((x) => x.id)) === JSON.stringify(launchedOrder.slice(0, 6)) &&
      (await get(base, '/coins/list?sort=nonsense')).status === 400,
    `newest first: ${launched.map((x) => x.symbol).join(' ')}; ${window.length} coin(s) launched in second ${middle.launchedAt}`,
  );

  const sorted = async (sort: string, key: (x: Row) => number) => {
    const values = (await list(`?sort=${sort}`)).map(key);
    return values.length === s.coins.length && values.every((v, i) => i === 0 || values[i - 1]! >= v);
  };
  check(
    'GET /coins/list sorted by last trade, market cap, volume and holders',
    (await sorted('bumped', (x) => Number(x.lastTradeAt ?? x.launchedAt))) && (await sorted('mcap', (x) => Number(x.marketCapUsd))) && (await sorted('volume24h', (x) => Number(x.volume24hUsd))) && (await sorted('holders', (x) => Number(x.holders))),
    'each list is in falling order of its key',
  );

  // ---- every coin
  // Outstanding per (recipient, asset, coin, kind), followed through the credits and payouts in chain order.
  type Step = { block: bigint; logIndex: number; credit?: Credit & { coin: string }; claim?: Claim };
  const steps: Step[] = [...s.coins.flatMap((c) => c.trades.flatMap((t) => t.credits.map((credit) => ({ block: BigInt(t.block), logIndex: credit.logIndex, credit: { ...credit, coin: c.token } })))), ...s.claims.map((claim) => ({ block: BigInt(claim.block), logIndex: claim.logIndex, claim }))].sort(
    (a, b) => Number(a.block - b.block) || a.logIndex - b.logIndex,
  );
  const ledger = new Map<string, { recipient: string; asset: string; coin: string; kind: string; credited: bigint; claimed: bigint }>();
  const payouts = new Map<string, { coin: string; kind: string; amount: bigint }[]>();
  for (const step of steps) {
    if (step.credit) {
      const k = `${step.credit.recipient}-${step.credit.asset}-${step.credit.coin}-${step.credit.kind}`;
      const row = ledger.get(k) ?? { recipient: step.credit.recipient, asset: step.credit.asset, coin: step.credit.coin, kind: step.credit.kind, credited: 0n, claimed: 0n };
      row.credited += BigInt(step.credit.amount);
      ledger.set(k, row);
    } else if (step.claim) {
      const parts: { coin: string; kind: string; amount: bigint }[] = [];
      for (const row of ledger.values()) {
        if (row.recipient !== step.claim.recipient || row.asset !== step.claim.asset || row.credited === row.claimed) continue;
        parts.push({ coin: row.coin, kind: row.kind, amount: row.credited - row.claimed });
        row.claimed = row.credited;
      }
      payouts.set(`${step.claim.tx}-${step.claim.logIndex}`, parts);
    }
  }

  let trades = 0;
  let credits = 0;
  for (const c of s.coins) {
    const page = await get(base, `/coin/${c.token}`);
    const coin = (page.body.coin ?? {}) as Row;
    const last = c.trades[c.trades.length - 1];
    fields(
      `${c.key}: the coin's settings`,
      coin,
      {
        launcher: s.launcher,
        name: c.text.name,
        symbol: c.text.symbol,
        image: c.text.image,
        metadata: c.text.metadata,
        context: c.text.context,
        creator: c.creator,
        poolId: c.poolId,
        pairedToken: c.settings.quoteToken,
        pairedSymbol: c.quoteSymbol,
        pairedDecimals: c.quoteDecimals,
        pairedPriced: c.priced,
        coinIsToken0: c.coinIsToken0,
        tickSpacing: c.tickSpacing,
        startingTick: c.startingTick,
        tickLower: c.position.tickLower,
        tickUpper: c.position.tickUpper,
        positionLiquidity: c.position.liquidity,
        buyTaxBps: c.settings.buyTaxBps,
        sellTaxBps: c.settings.sellTaxBps,
        burnShareBps: c.settings.burnBps,
        dividendShareBps: c.settings.dividendBps,
        platformShareBps: c.platformShareBps,
        protocolRecipient: c.protocolRecipient,
        platformRecipient: c.platformRecipient,
        minDividendHolding: c.settings.dividendBps > 0 ? c.settings.minDividendHolding : null,
        dividendContract: c.dividendContract,
        antiSnipe: c.settings.antiSnipe,
        metadataEditable: c.metadataEditable,
        metadataLocked: c.metadataLocked,
        metadataUpdatedAt: c.metadataUpdatedAt === null ? null : Number(c.metadataUpdatedAt),
        launchFeeWei: c.launchFeeWei,
        launchedAt: Number(c.launchedAt),
        launchBlock: c.launchBlock,
        launchTx: c.launchTx,
        totalSupply: c.totalSupply,
      },
      `${c.text.symbol} on ${c.quoteSymbol}, tax ${c.settings.buyTaxBps / 10_000}% / ${c.settings.sellTaxBps / 10_000}%, launched at block ${c.launchBlock}, launch fee ${c.launchFeeWei} wei`,
    );

    // the split of the buy tax in bps, against the hook's own rates for a buy
    const r = c.buyRates;
    const total = Number(BigInt(r.quoteRate) + BigInt(r.burnRate));
    const share = (rate: bigint) => (Number(rate) / total) * 10_000;
    const slotsShare = share(BigInt(r.creatorRate));
    const weightOf = (kind: string) => c.slots.filter((x) => x.kind === kind).reduce((n, x) => n + x.weightBps, 0) / 10_000;
    const split = { protocol: Number(coin.protocolBps), platform: Number(coin.platformBps), creator: Number(coin.creatorBps), rewards: Number(coin.rewardsBps), burn: Number(coin.burnBps), dividend: Number(coin.dividendBps) };
    const exact = { protocol: share(BigInt(r.protocolRate)), platform: slotsShare * weightOf('platform'), creator: slotsShare * weightOf('creator'), rewards: slotsShare * weightOf('recipient'), burn: share(BigInt(r.burnRate)), dividend: share(BigInt(r.dividendRate)) };
    const off = (Object.keys(split) as (keyof typeof split)[]).filter((k) => Math.abs(split[k] - exact[k]) > 1.5);
    check(
      `${c.key}: the split of the tax`,
      off.length === 0 && Object.values(split).reduce((n, x) => n + x, 0) === 10_000,
      `protocol ${split.protocol} / platform ${split.platform} / creator ${split.creator} / rewards ${split.rewards} / burn ${split.burn} / dividends ${split.dividend} bps of the tax (the hook's rates give ${Object.values(exact)
        .map((x) => x.toFixed(1))
        .join(' / ')})`,
    );

    const slots = (page.body.feeSlots ?? []) as Row[];
    check(
      `${c.key}: fee slots`,
      slots.length === c.slots.length && c.slots.every((x, i) => slots[i]!.slot === x.slot && slots[i]!.recipient === x.recipient && slots[i]!.admin === x.admin && slots[i]!.weightBps === x.weightBps && slots[i]!.kind === x.kind),
      c.slots.map((x) => `${x.kind} ${x.weightBps}`).join(', '),
    );

    // trades, exact
    const got = (await rows<Row>(base, 'coinTrades', `{ coin: "${c.token}" }`, TRADE_ROW)).sort((a, b) => Number(BigInt(String(a.blockNumber)) - BigInt(String(b.blockNumber))) || Number(a.logIndex) - Number(b.logIndex));
    const wrongTrades = c.trades.filter((t, i) => {
      const g = got[i];
      return !g || g.txHash !== t.tx || g.side !== t.side || g.amountToken !== t.amountToken || g.amountPaired !== t.amountPaired || g.feeQuote !== t.feeQuote || g.feeToken !== t.feeToken || g.trader !== t.trader || Number(g.timestamp) !== Number(t.timestamp) || g.blockNumber !== t.block || g.logIndex !== t.swapLogIndex;
    });
    check(`${c.key}: trades with their exact tax`, got.length === c.trades.length && wrongTrades.length === 0, wrongTrades.length ? `wrong: ${wrongTrades.map((t) => t.label).join(', ')} (indexer has ${got.length} trades, the chain ${c.trades.length})` : `${got.length} trades, tax ${c.totals.feesQuote} of ${c.quoteSymbol} and ${c.totals.burnCredited} coins`);
    trades += got.length;
    const wrongUsd = c.trades.filter((t, i) => {
      const g = got[i];
      if (!g) return true;
      const value = quoteUsd(c, BigInt(t.amountPaired));
      const fee = usd(units(BigInt(t.feeQuote), c.quoteDecimals) * perQuote(c) + units(BigInt(t.feeToken), 18) * Number(g.priceUsd));
      return !near(Number(g.valueUsd), value) || !near(Number(g.feeUsd), fee) || (c.priced ? Number(g.priceUsd) <= 0 : Number(g.priceUsd) !== 0);
    });
    check(`${c.key}: trades in USD`, wrongUsd.length === 0, wrongUsd.length ? `wrong: ${wrongUsd.map((t) => t.label).join(', ')}` : c.priced ? `volume $${got.reduce((n, g) => n + Number(g.valueUsd), 0).toFixed(2)} at ${c.quoteSymbol === 'ETH' ? `ETH $${ethUsd}` : '$1 per USDC'}` : `no USD price for ${c.quoteSymbol}: every USD figure is 0`);
    const pageTrades = (page.body.trades ?? []) as Row[];
    check(`${c.key}: the coin page lists the trades newest first`, pageTrades.length === Math.min(20, c.trades.length) && (!last || pageTrades[0]?.txHash === last.tx), `${pageTrades.length} trades on the page`);

    // credits, exact, each to its kind and slot
    const gotCredits = await rows<Row>(base, 'coinFeeCredits', `{ coin: "${c.token}" }`, CREDIT_ROW);
    const wantCredits = c.trades.flatMap((t) => t.credits.map((x) => ({ ...x, tx: t.tx })));
    const key = (x: { txHash?: unknown; tx?: unknown; logIndex: unknown }) => `${String(x.txHash ?? x.tx)}-${Number(x.logIndex)}`;
    const creditMap = new Map(gotCredits.map((g) => [key(g as never), g]));
    const wrongCredits = wantCredits.filter((x) => {
      const g = creditMap.get(key(x));
      return !g || g.kind !== x.kind || (g.slot ?? null) !== x.slot || g.recipient !== x.recipient || g.asset !== x.asset || g.amount !== x.amount;
    });
    const kinds = [...new Set(wantCredits.map((x) => x.kind))].sort();
    check(`${c.key}: fee credits by kind`, gotCredits.length === wantCredits.length && wrongCredits.length === 0, wrongCredits.length || gotCredits.length !== wantCredits.length ? `indexer ${gotCredits.length} credits, chain ${wantCredits.length}; wrong: ${wrongCredits.map((x) => `${x.kind}@${x.logIndex}`).join(', ')}` : `${gotCredits.length} credits: ${kinds.map((k) => `${k} ${sum(wantCredits.filter((x) => x.kind === k).map((x) => BigInt(x.amount)))}`).join(', ')}`);
    credits += gotCredits.length;
    const toTreasury = sum(wantCredits.filter((x) => x.recipient === s.treasury && ['protocol', 'antiSnipe', 'dividendRedirected'].includes(x.kind)).map((x) => BigInt(x.amount)));
    const gotToTreasury = sum(gotCredits.filter((g) => g.recipient === s.treasury && ['protocol', 'antiSnipe', 'dividendRedirected'].includes(String(g.kind))).map((g) => BigInt(String(g.amount))));
    check(`${c.key}: the protocol share is credited to the treasury`, gotToTreasury === toTreasury && toTreasury > 0n, `${toTreasury} of ${c.quoteSymbol} (protocol share, anti-snipe surcharge and redirected dividends)`);

    // the coin's totals and its pool state after the last trade
    fields(
      `${c.key}: totals`,
      coin,
      {
        tradeCount: c.totals.tradeCount,
        volumeTotalQuote: c.totals.volumeQuote,
        feesTotalQuote: c.totals.feesQuote,
        burnCreditedTotal: c.totals.burnCredited,
        burnedTotal: c.burnedTotal,
        deadBalance: c.deadBalance,
        holders: c.holders,
        lastTradeAt: last ? Number(last.timestamp) : null,
        ...(last ? { sqrtPriceX96: last.sqrtPriceX96, tick: last.tick, poolLiquidity: last.liquidity } : {}),
      },
      `${c.totals.tradeCount} trades, volume ${c.totals.volumeQuote} and tax ${c.totals.feesQuote} of ${c.quoteSymbol}, ${c.holders} holders, ${c.burnedTotal} coins burned`,
    );
    // the price, from the pool's own state after the last trade: (sqrtPriceX96 / 2^96)^2 is currency1 per currency0
    const ratio = last ? (Number(BigInt(last.sqrtPriceX96)) / 2 ** 96) ** 2 : 1.0001 ** c.startingTick;
    const priceQuote = (c.coinIsToken0 ? ratio : 1 / ratio) * 10 ** (18 - c.quoteDecimals);
    const circulating = units(BigInt(c.totalSupply) - BigInt(c.deadBalance), 18);
    const close = (a: number, b: number) => Math.abs(a - b) <= Math.abs(b) * 1e-6;
    check(
      `${c.key}: price and market cap from the pool's state`,
      close(Number(coin.priceQuote), priceQuote) && close(Number(coin.priceUsd), priceQuote * perQuote(c)) && Math.abs(Number(coin.marketCapUsd) - priceQuote * perQuote(c) * circulating) <= Math.max(0.01, priceQuote * perQuote(c) * circulating * 1e-6) && (!last || coin.poolLiquidity === c.position.liquidity),
      `${Number(coin.priceQuote)} ${c.quoteSymbol} a coin (the pool's state gives ${priceQuote}), market cap $${Number(coin.marketCapUsd)}, the seeded band [${c.position.tickLower}, ${c.position.tickUpper}] is the pool's whole liquidity`,
    );
    const wantVolume = usd(c.trades.reduce((n, t) => n + quoteUsd(c, BigInt(t.amountPaired)), 0));
    check(`${c.key}: totals in USD`, near(Number(coin.volumeTotalUsd), wantVolume, c.trades.length) && (c.priced ? Number(coin.priceUsd) > 0 && Number(coin.marketCapUsd) > 0 : Number(coin.priceUsd) === 0 && Number(coin.feesTotalUsd) === 0), `volume $${Number(coin.volumeTotalUsd)}, price $${Number(coin.priceUsd)}, market cap $${Number(coin.marketCapUsd)}`);

    // the periodic refresh ran after the last trade: the rolling day holds every trade of this short history
    check(
      `${c.key}: rolling figures from the periodic refresh`,
      Number(coin.trades24h) === c.totals.tradeCount && near(Number(coin.volume24hUsd), Number(coin.volumeTotalUsd), c.trades.length) && near(Number(coin.fees24hUsd), Number(coin.feesTotalUsd), c.trades.length) && near(Number(coin.volume7dUsd), Number(coin.volumeTotalUsd), c.trades.length),
      `24 h: ${coin.trades24h} trades, volume $${Number(coin.volume24hUsd)}, tax $${Number(coin.fees24hUsd)}`,
    );

    // balances of every holder
    const gotBalances = new Map((await rows<Row>(base, 'coinBalances', `{ coin: "${c.token}" }`, 'holder amount')).filter((b) => b.amount !== '0').map((b) => [String(b.holder), String(b.amount)]));
    const wrongBalances = Object.entries(c.balances).filter(([holder, amount]) => gotBalances.get(holder) !== amount);
    check(`${c.key}: balances`, wrongBalances.length === 0 && gotBalances.size === Object.keys(c.balances).length, wrongBalances.length ? wrongBalances.map(([h, a]) => `${h}: indexer ${gotBalances.get(h)}, chain ${a}`).join('; ') : `${gotBalances.size} addresses with a balance`);

    // what each recipient was credited, was paid and is still owed
    const gotLedger = new Map((await rows<Row>(base, 'coinFeeBalances', `{ coin: "${c.token}" }`, BALANCE_ROW)).map((b) => [String(b.id), b]));
    const wantLedger = [...ledger.entries()].filter(([, row]) => row.coin === c.token);
    const wrongLedger = wantLedger.filter(([k, row]) => {
      const g = gotLedger.get(k);
      return !g || g.credited !== row.credited.toString() || g.claimed !== row.claimed.toString() || g.outstanding !== (row.credited - row.claimed).toString();
    });
    check(`${c.key}: credited, claimed and outstanding per recipient and kind`, wrongLedger.length === 0 && gotLedger.size === wantLedger.length, wrongLedger.length ? wrongLedger.map(([k, row]) => `${k}: chain ${row.credited}/${row.claimed}, indexer ${gotLedger.get(k)?.credited}/${gotLedger.get(k)?.claimed}`).join('; ') : `${wantLedger.length} balances, ${wantLedger.filter(([, row]) => row.claimed > 0n).length} of them paid out`);

    // the fees block of the coin page, in USD
    const fees = (page.body.fees ?? {}) as { byKind?: Record<string, { creditedUsd: number; claimedUsd: number }>; toProtocolUsd?: number };
    const creditedUsd = (kind: string) => gotCredits.filter((g) => g.kind === kind).reduce((n, g) => n + Number(g.amountUsd), 0);
    const wrongKinds = Object.entries(fees.byKind ?? {}).filter(([kind, v]) => !near(v.creditedUsd, usd(creditedUsd(kind)), 2) || (!c.priced && kind !== 'burn' && v.creditedUsd !== 0));
    const toProtocol = usd(creditedUsd('protocol') + creditedUsd('antiSnipe') + creditedUsd('dividendRedirected'));
    check(`${c.key}: the coin page's fees per kind`, wrongKinds.length === 0 && near(Number(fees.toProtocolUsd), toProtocol, 3) && (c.priced ? near(toProtocol, quoteUsd(c, toTreasury), wantCredits.length) : toProtocol === 0), `to the protocol's recipient $${fees.toProtocolUsd}; ${Object.entries(fees.byKind ?? {}).filter(([, v]) => v.creditedUsd > 0).map(([k, v]) => `${k} $${v.creditedUsd} (paid out $${v.claimedUsd})`).join(', ') || 'no USD price'}`);

    // privacy
    const privacy = (page.body.privacy ?? {}) as Row;
    const seen = s.activity.filter((a) => a.coin === c.token && a.indexed).sort((a, b) => (a.tx === b.tx ? b.logIndex - a.logIndex : 0));
    const activity = await get(base, `/coin/${c.token}/privacy`);
    const items = (activity.body.items ?? []) as Row[];
    if (c.privacy) {
      const accounts = new Set(seen.flatMap((a) => (a.kind === 'wrap' ? [a.account] : [a.account, a.counterparty])));
      fields(
        `${c.key}: privacy state (${c.privacy.atLaunch ? 'at launch' : c.privacy.created ? 'switched on later' : 'switched on later, wrapper created by a stranger'})`,
        { ...privacy, coinPrivacy: coin.privacy, coinWrapper: coin.privacyWrapper },
        {
          enabled: true,
          coinPrivacy: true,
          wrapper: c.privacy.wrapper,
          coinWrapper: c.privacy.wrapper,
          vault: c.privacy.vault,
          wrapperCreatedByLauncher: c.privacy.created,
          enabledAt: Number(c.privacy.enabledAt),
          atLaunch: c.privacy.atLaunch,
          tx: c.privacy.tx,
          wrappedTotal: c.privacy.wrappedTotal,
          vaultBalance: c.privacy.vaultBalance,
          wraps: c.privacy.wraps,
          unwraps: 0,
          privateTransfers: c.privacy.privateTransfers,
          accounts: accounts.size,
        },
        `wrapper ${c.privacy.wrapper}, wrapped total ${c.privacy.wrappedTotal}, vault holds ${c.privacy.vaultBalance}${c.privacy.vaultBalance !== c.privacy.wrappedTotal ? ' (more: coins that reached the vault outside a wrap the indexer follows)' : ''}`,
      );
    } else {
      fields(`${c.key}: privacy state (plain)`, { ...privacy, coinPrivacy: coin.privacy, coinWrapper: coin.privacyWrapper }, { enabled: false, coinPrivacy: false, wrapper: null, coinWrapper: null, vault: null, wrappedTotal: '0', vaultBalance: null, wraps: 0 }, 'no private version');
    }
    const byLog = new Map(items.map((g) => [key(g as never), g]));
    const wrongActivity = seen.filter((a) => {
      const g = byLog.get(`${a.tx}-${a.logIndex}`);
      return !g || g.kind !== a.kind || g.account !== a.account || g.counterparty !== a.counterparty || (g.amount ?? null) !== a.amount || g.amountPublic !== (a.amount !== null) || g.handle !== (a.handle?.toLowerCase() ?? null);
    });
    const wrapsOnly = ((await get(base, `/coin/${c.token}/privacy?kind=wrap`)).body.items ?? []) as Row[];
    check(
      `${c.key}: wrapper activity`,
      items.length === seen.length && wrongActivity.length === 0 && activity.body.privacy === !!c.privacy && wrapsOnly.length === seen.filter((a) => a.kind === 'wrap').length,
      seen.length ? seen.map((a) => `${a.kind} ${a.amount ?? '(amount not public)'} for ${a.account}`).join('; ') : 'none',
    );
  }

  // ---- payouts: each one split over what the recipient was owed, per coin and kind
  const gotClaims = await rows<Row>(base, 'coinFeeClaims', '', CLAIM_ROW);
  for (const claim of s.claims) {
    const parts = payouts.get(`${claim.tx}-${claim.logIndex}`) ?? [];
    const mine = gotClaims.filter((g) => g.txHash === claim.tx && Number(g.logIndex) === claim.logIndex);
    const wrong = parts.filter((p) => !mine.some((g) => g.coin === p.coin && g.kind === p.kind && g.amount === p.amount.toString() && g.recipient === claim.recipient && g.asset === claim.asset && g.destination === claim.destination));
    check(
      `payout: ${claim.label}`,
      wrong.length === 0 && mine.length === parts.length && sum(mine.map((g) => BigInt(String(g.amount)))) === BigInt(claim.amount) && sum(parts.map((p) => p.amount)) === BigInt(claim.amount),
      `${claim.amount} paid to ${claim.destination}, booked as ${parts.map((p) => `${coinsByToken.get(p.coin)?.key} ${p.kind} ${p.amount}`).join(' + ')}`,
    );
  }
  check('payouts: nothing else was booked', gotClaims.length === [...payouts.values()].reduce((n, p) => n + p.length, 0), `${gotClaims.length} payout rows for ${s.claims.length} payouts`);

  // ---- a slot that changed hands
  const gotUpdates = await rows<Row>(base, 'coinFeeSlotUpdates', '', 'id coin slot field from to txHash');
  const wrongUpdates = s.slotUpdates.filter((u) => !gotUpdates.some((g) => g.coin === u.coin && g.slot === u.slot && g.field === u.field && g.from === u.from && g.to === u.to && g.txHash === u.tx));
  check("a fee slot's new recipient and admin", wrongUpdates.length === 0 && gotUpdates.length === s.slotUpdates.length, s.slotUpdates.map((u) => `slot ${u.slot} ${u.field}: ${u.from} -> ${u.to}`).join('; '));

  // ---- wallets
  const wallet = async (role: string) => {
    const address = s.accounts[role]!;
    const res = await get(base, `/wallet/${address}/privacy`);
    const coins = (res.body.coins ?? []) as Row[];
    const history = ((res.body.history as { items?: Row[] } | undefined)?.items ?? []) as Row[];
    const seen = s.activity.filter((a) => a.indexed && (a.account === address || a.counterparty === address));
    const role0 = (a: Activity) => (a.kind === 'wrap' ? (a.account === address ? 'wrapped' : 'paid') : a.kind === 'unwrap' ? (a.account === address ? 'unwrapped' : 'received') : a.account === address ? 'sent' : 'received');
    const wrongHistory = seen.filter((a) => !history.some((g) => g.txHash === a.tx && Number(g.logIndex) === a.logIndex && g.role === role0(a) && (g.amount ?? null) === a.amount));
    // the record per coin: the wraps that credited this address, and its private sends
    const recorded = new Map<string, { wrappedIn: bigint; wraps: number; out: number; in: number }>();
    for (const a of s.activity.filter((x) => x.indexed)) {
      const add = (who: string, d: Partial<{ wrappedIn: bigint; wraps: number; out: number; in: number }>) => {
        if (who !== address) return;
        const r = recorded.get(a.coin) ?? { wrappedIn: 0n, wraps: 0, out: 0, in: 0 };
        recorded.set(a.coin, { wrappedIn: r.wrappedIn + (d.wrappedIn ?? 0n), wraps: r.wraps + (d.wraps ?? 0), out: r.out + (d.out ?? 0), in: r.in + (d.in ?? 0) });
      };
      if (a.kind === 'wrap') add(a.account, { wrappedIn: BigInt(a.amount ?? '0'), wraps: 1 });
      if (a.kind === 'transfer') {
        add(a.account, { out: 1 });
        add(a.counterparty, { in: 1 });
      }
    }
    const wrongCoins = [...recorded].filter(([token, r]) => {
      const g = coins.find((x) => (x.coin as Row).id === token);
      const balance = coinsByToken.get(token)!.balances[address] ?? '0';
      return !g || g.wrappedIn !== r.wrappedIn.toString() || g.wraps !== r.wraps || g.transfersOut !== r.out || g.transfersIn !== r.in || g.balance !== balance || g.privateSends !== r.out + r.in > 0 || g.unwrappedOut !== '0';
    });
    check(
      `GET /wallet/:address/privacy for the ${role}`,
      res.body.address === address && history.length === seen.length && wrongHistory.length === 0 && coins.length === recorded.size && wrongCoins.length === 0,
      `${coins.length} coin(s) with a public record: ${[...recorded].map(([token, r]) => `${coinsByToken.get(token)?.key} wrapped in ${r.wrappedIn}${r.out + r.in > 0 ? `, private sends ${r.out} out / ${r.in} in` : ''}`).join('; ') || 'none'}; history ${seen.map(role0).join(', ') || 'empty'}`,
    );
  };
  for (const role of ['holder', 'creator', 'stranger', 'secondCreator', 'trader']) await wallet(role);

  // ---- the accounts table and the rollup
  const accounts = await rows<Row>(base, 'privacyAccounts', '', ACCOUNT_ROW);
  const wrappers = await rows<Row>(base, 'privacyWrappers', '', 'id coin vault wrapperFactory created atLaunch enabledAt blockNumber txHash');
  const allActivity = await rows<Row>(base, 'privacyActivitys', '', ACTIVITY_ROW);
  const indexed = s.activity.filter((a) => a.indexed);
  check('GraphQL privacyWrappers, privacyActivitys, privacyAccounts', wrappers.length === s.coins.filter((c) => c.privacy).length && allActivity.length === indexed.length && accounts.every((a) => BigInt(String(a.unwrappedOut)) === 0n), `${wrappers.length} wrappers, ${allActivity.length} activity rows, ${accounts.length} account records; the wrap made before a wrapper was recorded is in none of them`);
  const stats = (await gql<{ coinStats: Row | null }>(base, '{ coinStats(id: "global") { coins privacyCoins trades wraps unwraps launchFeesWei volumeTotalUsd feesTotalUsd feesProtocolUsd feesPlatformUsd feesCreatorUsd feesClaimedUsd volume24hUsd fees24hUsd ethPriceUsd } }')).coinStats ?? {};
  const coinRows = await rows<Row>(base, 'coins', '', 'id volumeTotalUsd feesTotalUsd volume24hUsd');
  const total = (field: string) => usd(coinRows.reduce((n, r) => n + Number(r[field]), 0));
  check(
    'coinStats sums the coins',
    near(Number(stats.volumeTotalUsd), total('volumeTotalUsd'), trades) && near(Number(stats.feesTotalUsd), total('feesTotalUsd'), trades) && near(Number(stats.volume24hUsd), total('volume24hUsd'), trades) && Number(stats.volume24hUsd) > 0,
    `volume $${Number(stats.volumeTotalUsd)} (24 h $${Number(stats.volume24hUsd)}), tax $${Number(stats.feesTotalUsd)}, paid out $${Number(stats.feesClaimedUsd)}`,
  );
  fields(
    'coinStats, the rollup over every coin',
    stats,
    { coins: s.coins.length, privacyCoins: s.coins.filter((c) => c.privacy).length, trades, wraps: indexed.filter((a) => a.kind === 'wrap').length, unwraps: 0, launchFeesWei: sum(s.coins.map((c) => BigInt(c.launchFeeWei))).toString(), ethPriceUsd: ethUsd },
    `${s.coins.length} coins, ${trades} trades, ${credits} credits, launch fees ${sum(s.coins.map((c) => BigInt(c.launchFeeWei)))} wei, volume $${Number(stats.volumeTotalUsd)}, to the protocol's recipient $${Number(stats.feesProtocolUsd)}`,
  );
  const launcherRow = (await gql<{ coinLauncher: Row | null }>(base, `{ coinLauncher(id: "${s.launcher}") { platformShareBps platformRecipient minTaxBps maxTaxBps maxRewardRows launchFeeWei wrapperFactory } }`)).coinLauncher ?? {};
  fields('coinLauncher, the launcher\'s terms', launcherRow, { platformShareBps: s.coins[0]!.platformShareBps, platformRecipient: s.treasury, launchFeeWei: s.coins[0]!.launchFeeWei }, `platform share ${launcherRow.platformShareBps} bps, tax ${launcherRow.minTaxBps} to ${launcherRow.maxTaxBps}, launch fee ${launcherRow.launchFeeWei} wei`);

  const blocked = await rows<Row>(base, 'coinQuoteBlockeds', '', 'id launcher quote blocked txHash');
  check(
    'coinQuoteBlocked, a paired asset the owner blocked and admitted again',
    blocked.length === s.quoteBlocks.length && s.quoteBlocks.every((q) => blocked.some((g) => g.quote === q.quote && g.blocked === q.blocked && g.txHash === q.tx && g.launcher === s.launcher)),
    s.quoteBlocks.map((q) => `${q.quote}: blocked ${q.blocked}, as its last change says`).join('; '),
  );

  // ---- these coins are in none of the agent coins' lists
  const some = s.coins[0]!;
  const [tokensList, bumped, search, trending, tokenFees, market, creatorPage, notACoin] = await Promise.all([
    get(base, '/tokens/list'),
    get(base, '/tokens/bumped'),
    get(base, `/search?q=${encodeURIComponent(some.text.symbol)}`),
    get(base, '/tokens/trending'),
    get(base, `/token/${some.token}/fees`),
    get(base, `/market/${some.token}`),
    get(base, `/creator/${some.creator}`),
    get(base, `/coin/${s.launcher}`),
  ]);
  const lists = JSON.stringify([tokensList.body, bumped.body, search.body, trending.body]);
  const agentTables = await gql<Record<string, { items: Row[] }>>(base, '{ tokens { items { id } } trades { items { id } } balances { items { id } } feeCredits { items { id } } feeClaims { items { id } } agents { items { id } } pools { items { id } } }');
  check(
    "no coin of this path is in an agent coin's route or table",
    !s.coins.some((c) => lists.includes(c.token)) && tokenFees.body.source === null && market.status === 404 && ((creatorPage.body.coins as Row[] | undefined) ?? []).length === 0 && Object.values(agentTables).every((t) => t.items.length === 0) && notACoin.status === 404,
    '/tokens/list, /tokens/bumped, /tokens/trending and /search name none of them; /token/:id/fees knows no such token, /market/:token is 404, /creator/:address lists no coin; tokens, pools, trades, balances, feeCredits, feeClaims and agents hold 0 rows; /coin/<not a coin> is 404',
  );
}

// ------------------------------------------------------------------ the blocks the node replaced

/**
 * The two buys the node moved into one replacement block: each is one trade, with its credits, at the block and log
 * index the chain has now, and nothing of the two blocks that were replaced is left (the block after the replacement
 * block held the second buy before and holds no trade now). An indexer that did not roll back would answer three or
 * four trades, or the second buy one block too late.
 */
async function replaced(base: string, s: Scenario) {
  const r = s.reorg!;
  const txs = `[${r.txs.map((t) => JSON.stringify(t)).join(', ')}]`;
  const want = s.coins.flatMap((c) => c.trades).filter((t) => r.txs.includes(t.tx));
  const trades = await rows<Row>(base, 'coinTrades', `{ txHash_in: ${txs} }`, 'id txHash blockNumber logIndex');
  const credits = await rows<Row>(base, 'coinFeeCredits', `{ txHash_in: ${txs} }`, 'id txHash blockNumber logIndex');
  const wantCredits = want.reduce((n, t) => n + t.credits.length, 0);
  const next = (BigInt(r.block) + 1n).toString();
  const left = await rows<Row>(base, 'coinTrades', `{ blockNumber: "${next}" }`, 'id');
  const placed = want.every((t) => trades.filter((g) => g.txHash === t.tx).length === 1 && trades.some((g) => g.txHash === t.tx && String(g.blockNumber) === t.block && Number(g.logIndex) === t.swapLogIndex));
  check(
    'the two blocks the node replaced: each buy once, where the chain has it now',
    want.length === r.txs.length && trades.length === r.txs.length && placed && credits.length === wantCredits && credits.every((x) => String(x.blockNumber) === r.block) && left.length === 0,
    `${trades.length} trades and ${credits.length} credits of the ${r.txs.length} moved buys, all in block ${r.block} at log ${trades.map((g) => g.logIndex).join(' and ')}; block ${next} (where the second buy was before) has ${left.length} trades`,
  );
}

// ------------------------------------------------------------------ two indexers that must agree

/** Fields that are the time of the answer, not part of it. */
const VOLATILE = new Set(['readAt', 'indexedAt', 'generatedAt', 'asOf']);
const stable = (v: unknown): unknown => (Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Row).filter(([k]) => !VOLATILE.has(k)).map(([k, x]) => [k, stable(x)])) : v);

async function sameAnswers(what: string, a: string, b: string, reads: { name: string; read: (base: string) => Promise<unknown> }[]) {
  const differing: string[] = [];
  for (const r of reads) {
    const [x, y] = await Promise.all([r.read(a), r.read(b)]);
    if (JSON.stringify(stable(x)) !== JSON.stringify(stable(y))) differing.push(r.name);
  }
  check(what, differing.length === 0, differing.length ? `different: ${differing.join(', ')}` : `${reads.length} reads answered the same by both`);
}

const sortRows = (list: Row[]) => [...list].sort(by((x) => String(x.id)));

/** Everything of this path: both indexers must tell the same story whatever way they came to it (block by block, or in a backfill). */
function coinReads(s: Scenario) {
  const table = (field: string, selection: string) => ({ name: `GraphQL ${field}`, read: async (base: string) => sortRows(await rows<Row>(base, field, '', selection)) });
  return [
    table('coins', COIN_ROW),
    table('coinTrades', TRADE_ROW),
    table('coinFeeCredits', CREDIT_ROW),
    table('coinFeeBalances', BALANCE_ROW),
    table('coinFeeClaims', CLAIM_ROW),
    table('coinBalances', 'id coin holder amount'),
    table('coinFeeSlots', 'id coin slot recipient admin weightBps bps kind'),
    table('coinPools', 'id coin currency0 currency1 fee tickSpacing hooks'),
    table('coinFeeSlotUpdates', 'id coin slot field from to timestamp blockNumber txHash'),
    table('privacyWrappers', 'id coin vault wrapperFactory created atLaunch enabledAt blockNumber txHash'),
    table('privacyActivitys', ACTIVITY_ROW),
    table('privacyAccounts', ACCOUNT_ROW),
    table('coinLaunchers', 'id platformShareBps platformRecipient minTaxBps maxTaxBps maxRewardRows launchFeeWei wrapperFactory'),
    table('coinQuoteBlockeds', 'id launcher quote blocked updatedAt txHash'),
    { name: 'GraphQL coinStats', read: (base: string) => gql(base, '{ coinStats(id: "global") { coins privacyCoins trades volumeTotalUsd feesTotalUsd feesProtocolUsd feesPlatformUsd feesCreatorUsd feesBurnUsd feesDividendUsd feesClaimedUsd launchFeesWei wraps unwraps } }') },
    { name: 'GET /coins/list', read: async (base: string) => (await get(base, '/coins/list?sort=launched')).body },
    ...s.coins.flatMap((c) => [
      { name: `GET /coin/${c.key}`, read: async (base: string) => (await get(base, `/coin/${c.token}`)).body },
      { name: `GET /coin/${c.key}/privacy`, read: async (base: string) => (await get(base, `/coin/${c.token}/privacy`)).body },
    ]),
    ...Object.entries(s.accounts).map(([role, address]) => ({ name: `GET /wallet/${role}/privacy`, read: async (base: string) => (await get(base, `/wallet/${address}/privacy`)).body })),
  ];
}

/** Every route and table that existed before this path: the same answer with and without the coin launcher settings. */
function agentReads(s: Scenario) {
  const table = (field: string, selection: string) => ({ name: `GraphQL ${field}`, read: async (base: string) => sortRows(await rows<Row>(base, field, '', selection)) });
  const route = (path: string) => ({ name: `GET ${path.split('?')[0]}`, read: async (base: string) => get(base, path) });
  const anyone = s.accounts.creator!;
  const token = s.coins[0]!.token;
  return [
    table('tokens', 'id symbol name creator source priceUsd marketCapUsd holders'),
    table('agents', 'id status'),
    table('pools', 'id'),
    table('trades', 'id'),
    table('balances', 'id amount'),
    table('feeSlots', 'id'),
    table('feeCredits', 'id'),
    table('feeBalances', 'id'),
    table('feeClaims', 'id'),
    table('feeAccruals', 'id'),
    table('burns', 'id'),
    table('fuels', 'id'),
    table('milestones', 'id'),
    table('sessionKeys', 'id'),
    table('dailyStats', 'id launches volumeUsd'),
    table('sourceStatss', 'id tokens volumeTotalUsd feesTotalUsd'),
    { name: 'GraphQL platformStats', read: (base: string) => gql(base, '{ platformStats(id: "global") { tokens agentsAwake volume24hUsd volumeTotalUsd feesTotalUsd bootToken bootPriceUsd graduationThresholdUsd ethPriceUsd updatedAt } }') },
    { name: 'GraphQL priceFeed', read: (base: string) => gql(base, '{ priceFeed(id: "ETH/USD") { priceUsd blockNumber } }') },
    route('/tokens/list'),
    route('/tokens/bumped'),
    route('/tokens/trending'),
    route('/leaderboards/volume'),
    route('/search?q=coin'),
    route(`/creator/${anyone}`),
    route(`/token/${token}/fees`),
    route(`/market/${token}`),
    route(`/treasury/${anyone}`),
    route(`/holdings/${anyone}`),
    route(`/fuel/${anyone}`),
    route('/platform/fees'),
    route('/platform/feed'),
  ];
}

async function run(dir: string) {
  const s = JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')) as Scenario;
  const base = localUrl('INDEXER_URL', need('INDEXER_URL'));
  const rpcUrl = localUrl('LOCAL_FORK_RPC_URL', need('LOCAL_FORK_RPC_URL'));
  const node = createPublicClient({ transport: http(rpcUrl) });
  const head = await node.getBlockNumber();
  const [, answer] = await node.readContract({ address: '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70', abi: parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']), functionName: 'latestRoundData' });
  const ethUsd = usd(Number(answer) / 1e8);

  const at = await waitFor(base, head, label);
  check('the indexer is caught up with the local node', at >= head, `indexed to block ${at}, the node is at ${head}`);
  await verify(base, s, ethUsd);
  if (s.reorg) await replaced(base, s);

  const other = (process.env.INDEXER_OTHER_URL ?? '').trim();
  if (other) {
    const url = localUrl('INDEXER_OTHER_URL', other);
    await waitFor(url, head, 'the second indexer');
    await sameAnswers('an indexer that followed the chain block by block and one that read it in a backfill answer the same', base, url, coinReads(s));
  }
  const baseline = (process.env.INDEXER_BASELINE_URL ?? '').trim();
  if (baseline) {
    const url = localUrl('INDEXER_BASELINE_URL', baseline);
    await waitFor(url, head, 'the indexer without the coin launcher settings');
    await sameAnswers('every earlier route and table answers the same with and without the coin launcher settings', base, url, agentReads(s));
    const off = await get(url, '/coins/list');
    check('without the coin launcher settings the path is off', off.status === 200 && ((off.body.items as Row[] | undefined) ?? []).length === 0, 'GET /coins/list answers an empty list');
  }
}

async function main() {
  const dir = need('LOCAL_FORK_DIR');
  try {
    await run(dir);
  } catch (err) {
    // a check that could not be made is a failed check, and what was checked before it is still recorded
    check('the check ran to its end', false, err instanceof Error ? err.message : String(err));
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `indexer-checks-${label}.json`), `${JSON.stringify(results, null, 2)}\n`);
  const failed = results.filter((r) => r.outcome === 'failed').length;
  console.log(`${results.length} checks, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
