/**
 * The indexing side of coins without an agent: swaps, transfers, tax credits and escrow payouts written to the `coin*`
 * tables (ponder.schema.ts). No `ponder.on` registrations here. Nothing in this file writes a table of the agent
 * coins: not `token`, `trade`, `balance`, the fee tables or the platform rollups, and not `priceFeed` either, whose
 * refresh times decide the ETH price an agent coin's trade is valued at (`coinEthUsd` keeps its own copy).
 */
import { and, eq } from 'ponder';
import * as schema from 'ponder:schema';
import type { Address, Hex } from 'viem';

import { ChainlinkAggregatorAbi } from '../../abis/ChainlinkAggregator';
import { safeMessage } from '../../rpc-budget';
import { secondsBetweenBlocks } from './blocks';
import { burnOf, coinSwapFigures, matchSlots, slotCreditKind, type CoinMarket, type HookCredit, type HookSwap } from './coin-swaps';
import type { CoinFeeKind } from './coin-launch';
import { indexerEnv } from './env';
import { allocateClaim } from './fees';
import { chainlinkToUsd, toUnits, usd } from './price';
import { marketCapUsd, quoteUsd } from './quote';
import { DEAD_ADDRESS, lc, ZERO_ADDRESS, type Ctx } from './store';
import { addTrade, windowFields, type Bucket } from './windows';

export type CoinRow = typeof schema.coin.$inferSelect;

export const COIN_STATS_ID = 'global';
/** Re-read ETH/USD at most this often from event handlers, in chain time. */
const ETH_USD_MAX_AGE_SEC = 600;

// ------------------------------------------------------------------ totals

type StatsDelta = Partial<{
  coins: number;
  privacyCoins: number;
  trades: number;
  volumeTotalUsd: number;
  feesTotalUsd: number;
  feesProtocolUsd: number;
  feesPlatformUsd: number;
  feesCreatorUsd: number;
  feesBurnUsd: number;
  feesDividendUsd: number;
  feesClaimedUsd: number;
  launchFeesWei: bigint;
  wraps: number;
  unwraps: number;
}>;

const emptyStats = (ts: number) => ({
  id: COIN_STATS_ID,
  coins: 0,
  privacyCoins: 0,
  trades: 0,
  volumeTotalUsd: 0,
  feesTotalUsd: 0,
  feesProtocolUsd: 0,
  feesPlatformUsd: 0,
  feesCreatorUsd: 0,
  feesBurnUsd: 0,
  feesDividendUsd: 0,
  feesClaimedUsd: 0,
  launchFeesWei: 0n,
  volume24hUsd: 0,
  fees24hUsd: 0,
  wraps: 0,
  unwraps: 0,
  ethPriceUsd: 0,
  ethPriceBlock: 0n,
  updatedAt: ts,
});

/** Add to the totals over every coin without an agent (`coinStats`). */
export async function bumpCoinStats(context: Ctx, ts: number, d: StatsDelta) {
  const add = (a: number, b: number | undefined) => usd(a + (b ?? 0));
  const next = (r: ReturnType<typeof emptyStats>) => ({
    coins: r.coins + (d.coins ?? 0),
    privacyCoins: r.privacyCoins + (d.privacyCoins ?? 0),
    trades: r.trades + (d.trades ?? 0),
    volumeTotalUsd: add(r.volumeTotalUsd, d.volumeTotalUsd),
    feesTotalUsd: add(r.feesTotalUsd, d.feesTotalUsd),
    feesProtocolUsd: add(r.feesProtocolUsd, d.feesProtocolUsd),
    feesPlatformUsd: add(r.feesPlatformUsd, d.feesPlatformUsd),
    feesCreatorUsd: add(r.feesCreatorUsd, d.feesCreatorUsd),
    feesBurnUsd: add(r.feesBurnUsd, d.feesBurnUsd),
    feesDividendUsd: add(r.feesDividendUsd, d.feesDividendUsd),
    feesClaimedUsd: add(r.feesClaimedUsd, d.feesClaimedUsd),
    launchFeesWei: r.launchFeesWei + (d.launchFeesWei ?? 0n),
    wraps: r.wraps + (d.wraps ?? 0),
    unwraps: r.unwraps + (d.unwraps ?? 0),
    updatedAt: Math.max(r.updatedAt, ts),
  });
  await context.db
    .insert(schema.coinStats)
    .values({ ...emptyStats(ts), ...next(emptyStats(ts)) })
    .onConflictDoUpdate((r) => next(r as ReturnType<typeof emptyStats>));
}

type FeeStats = Pick<StatsDelta, 'feesProtocolUsd' | 'feesPlatformUsd' | 'feesCreatorUsd' | 'feesBurnUsd' | 'feesDividendUsd'>;

/** Which total a credit of a kind adds to. */
export function statsDeltaOf(kind: CoinFeeKind, amountUsd: number): FeeStats {
  if (kind === 'platform') return { feesPlatformUsd: amountUsd };
  if (kind === 'creator' || kind === 'recipient') return { feesCreatorUsd: amountUsd };
  if (kind === 'burn') return { feesBurnUsd: amountUsd };
  if (kind === 'dividend') return { feesDividendUsd: amountUsd };
  if (kind === 'protocol' || kind === 'antiSnipe' || kind === 'dividendRedirected') return { feesProtocolUsd: amountUsd };
  return {};
}

function addFeeStats(a: StatsDelta, b: FeeStats): StatsDelta {
  const out = { ...a };
  for (const [k, v] of Object.entries(b) as [keyof FeeStats, number][]) out[k] = (out[k] ?? 0) + v;
  return out;
}

// ------------------------------------------------------------------ prices

/**
 * ETH/USD for this path's handlers, at most ten minutes of chain time old. It is kept on the `coinStats` row: the agent
 * coins' cached price (`priceFeed`) is read when it is fresh enough and never written from here, so those coins are
 * valued at exactly the prices they would have without this path.
 */
export async function coinEthUsd(context: Ctx, blockNumber: bigint): Promise<number> {
  const env = indexerEnv();
  const fresh = (at: bigint) => secondsBetweenBlocks(env.chainId, at, blockNumber) < ETH_USD_MAX_AGE_SEC;
  const own = await context.db.find(schema.coinStats, { id: COIN_STATS_ID });
  if (own && own.ethPriceUsd > 0 && own.ethPriceBlock <= blockNumber && fresh(own.ethPriceBlock)) return own.ethPriceUsd;
  const keep = async (priceUsd: number, at: bigint) => {
    await context.db
      .insert(schema.coinStats)
      .values({ ...emptyStats(0), ethPriceUsd: priceUsd, ethPriceBlock: at })
      .onConflictDoUpdate({ ethPriceUsd: priceUsd, ethPriceBlock: at });
    return priceUsd;
  };
  const shared = await context.db.find(schema.priceFeed, { id: 'ETH/USD' });
  if (shared && shared.priceUsd > 0 && shared.blockNumber <= blockNumber && fresh(shared.blockNumber)) return keep(shared.priceUsd, shared.blockNumber);
  try {
    const [, answer] = await context.client.readContract({ abi: ChainlinkAggregatorAbi, address: env.ethUsdFeed, functionName: 'latestRoundData' });
    const priceUsd = usd(chainlinkToUsd(answer, 8));
    if (priceUsd > 0) return keep(priceUsd, blockNumber);
  } catch (err) {
    console.warn(`[indexer] Chainlink ETH/USD read failed at block ${blockNumber}: ${safeMessage(err)}`);
  }
  return own?.ethPriceUsd || shared?.priceUsd || 0;
}

/**
 * The columns that price a coin. A paired asset without a USD price is given the unknown symbol whatever its own
 * `symbol()` says, so a token that calls itself ETH or USDC is never valued as one.
 */
export function coinMarket(c: CoinRow): CoinMarket {
  return { ...c, pairedSymbol: c.pairedPriced ? c.pairedSymbol : '?' };
}

/** USD value of an amount of the coin itself (at its pool price) or of its paired asset; 0 for anything else. */
export function coinAssetUsd(c: Pick<CoinRow, 'id' | 'pairedToken' | 'pairedSymbol' | 'pairedDecimals' | 'pairedPriced' | 'priceUsd'>, asset: string, amount: bigint, ethUsd: number): number {
  const a = lc(asset);
  if (a === c.id) return usd(toUnits(amount, 18) * c.priceUsd);
  if (a === c.pairedToken && c.pairedPriced) return usd(toUnits(amount, c.pairedDecimals) * quoteUsd(c.pairedSymbol, ethUsd));
  return 0;
}

// ------------------------------------------------------------------ swaps

export type SwapMeta = { txHash: Hex; blockNumber: bigint; timestamp: number; /** The transaction's sender: the trader. */ from: Address };

async function bucketsOf(context: Ctx, coin: Hex): Promise<Bucket[]> {
  const row = await context.db.find(schema.coinWindow, { id: coin });
  return ((row?.buckets as Bucket[] | undefined) ?? []).slice();
}

/** A coin's hourly buckets, for the snapshot's rolling figures. */
export const coinBuckets = bucketsOf;

/** The hook's `MAX_FEE_SLOTS`. */
const MAX_FEE_SLOTS = 7;

/**
 * A coin's fee slots in slot order, read by key (`<coin>-<slot>`, slots are numbered from 0 without gaps) rather than
 * by a query: this runs once per swap, and a query makes Ponder write its pending rows out first.
 */
async function coinSlots(context: Ctx, coin: Hex) {
  const out: (typeof schema.coinFeeSlot.$inferSelect)[] = [];
  for (let slot = 0; slot < MAX_FEE_SLOTS; slot++) {
    const row = await context.db.find(schema.coinFeeSlot, { id: `${coin}-${slot}` });
    if (!row) break;
    out.push(row);
  }
  return out;
}

/**
 * Book one swap of a coin's pool whole (lib/coin-swaps.ts `hookSwaps`): the trade, the coin's pool state, price and
 * rolling figures, and every credit the hook made for it, each to its slot's or kind's balance. Applied once: a swap
 * whose trade row exists is left alone. Returns false when nothing was written.
 */
export async function applyHookSwap(context: Ctx, c: CoinRow, g: HookSwap, m: SwapMeta): Promise<boolean> {
  if (!g.swap) {
    console.warn(`[indexer] coin ${c.id}: the hook's Trade at log ${g.tradeLogIndex} of ${m.txHash} has no PoolManager Swap in the receipt; skipping it`);
    return false;
  }
  const tradeId = `${m.txHash}-${g.swap.logIndex}`;
  if (await context.db.find(schema.coinTrade, { id: tradeId })) return false;

  const ethUsd = await coinEthUsd(context, m.blockNumber);
  const f = coinSwapFigures(coinMarket(c), { ...g, swap: g.swap }, ethUsd);
  await context.db.insert(schema.coinTrade).values({
    id: tradeId,
    coin: c.id,
    trader: lc(m.from),
    sender: lc(g.swap.sender),
    side: f.view.side,
    amountToken: f.view.amountToken,
    amountPaired: f.view.amountPaired,
    priceQuote: f.market.priceQuote,
    priceUsd: f.market.priceUsd,
    valueUsd: f.valueUsd,
    feeQuote: f.feeQuote,
    feeToken: f.feeToken,
    feeUsd: f.feeUsd,
    timestamp: m.timestamp,
    blockNumber: m.blockNumber,
    logIndex: g.swap.logIndex,
    txHash: m.txHash,
  });

  const buckets = addTrade(await bucketsOf(context, c.id), m.timestamp, f.valueUsd, f.feeUsd, f.market.priceUsd);
  await context.db.insert(schema.coinWindow).values({ id: c.id, buckets }).onConflictDoUpdate({ buckets });

  // Credits: each slot credit to its slot, in the hook's own order.
  const slots = await coinSlots(context, c.id);
  const slotCredits = g.credits.filter((x) => x.kind === 'slot');
  const matched = matchSlots(slotCredits, slots);
  const priced = { ...c, priceUsd: f.market.priceUsd };
  const sums = { protocol: 0, dividend: 0, redirected: 0 };
  let protocolRecipient = c.protocolRecipient;
  let dividendContract = c.dividendContract;
  let stats: StatsDelta = { trades: 1, volumeTotalUsd: f.valueUsd, feesTotalUsd: f.feeUsd };
  for (const credit of g.credits) {
    if (credit.amount === 0n) continue;
    const slot = credit.kind === 'slot' ? (matched[slotCredits.indexOf(credit)] ?? null) : null;
    const kind: CoinFeeKind = credit.kind === 'slot' ? slotCreditKind(slot) : credit.kind;
    const amountUsd = coinAssetUsd(priced, credit.asset, credit.amount, ethUsd);
    await bookCredit(context, c.id, credit, kind, slot?.slot ?? null, amountUsd, tradeId, m);
    if (kind === 'protocol' || kind === 'antiSnipe' || kind === 'dividendRedirected') {
      sums.protocol += amountUsd;
      protocolRecipient ??= credit.recipient;
    }
    if (kind === 'dividend') {
      sums.dividend += amountUsd;
      dividendContract ??= credit.recipient;
    }
    if (kind === 'dividendRedirected') sums.redirected += amountUsd;
    stats = addFeeStats(stats, statsDeltaOf(kind, amountUsd));
  }

  await context.db.update(schema.coin, { id: c.id }).set((row) => ({
    sqrtPriceX96: g.swap!.sqrtPriceX96,
    tick: g.swap!.tick,
    poolLiquidity: g.swap!.liquidity,
    ...f.market,
    ...windowFields(buckets, m.timestamp, f.market.priceUsd),
    tradeCount: row.tradeCount + 1,
    volumeTotalUsd: usd(row.volumeTotalUsd + f.valueUsd),
    volumeTotalQuote: row.volumeTotalQuote + f.view.amountPaired,
    feesTotalUsd: usd(row.feesTotalUsd + f.feeUsd),
    feesTotalQuote: row.feesTotalQuote + f.feeQuote,
    feesProtocolUsd: usd(row.feesProtocolUsd + sums.protocol),
    dividendsTotalUsd: usd(row.dividendsTotalUsd + sums.dividend),
    dividendsRedirectedUsd: usd(row.dividendsRedirectedUsd + sums.redirected),
    burnCreditedTotal: row.burnCreditedTotal + burnOf(g),
    lastTradeAt: m.timestamp,
    protocolRecipient,
    dividendContract,
  }));
  await bumpCoinStats(context, m.timestamp, stats);
  return true;
}

async function bookCredit(context: Ctx, coin: Hex, credit: HookCredit, kind: CoinFeeKind, slot: number | null, amountUsd: number, tradeId: string, m: SwapMeta) {
  await context.db.insert(schema.coinFeeCredit).values({
    id: `${m.txHash}-${credit.logIndex}`,
    coin,
    poolId: credit.poolId,
    kind,
    slot,
    recipient: credit.recipient,
    asset: credit.asset,
    amount: credit.amount,
    amountUsd,
    tradeId,
    timestamp: m.timestamp,
    blockNumber: m.blockNumber,
    logIndex: credit.logIndex,
    txHash: m.txHash,
  });
  await context.db
    .insert(schema.coinFeeBalance)
    .values({
      id: `${credit.recipient}-${credit.asset}-${coin}-${kind}`,
      recipient: credit.recipient,
      asset: credit.asset,
      coin,
      kind,
      credited: credit.amount,
      claimed: 0n,
      outstanding: credit.amount,
      creditedUsd: amountUsd,
      claimedUsd: 0,
    })
    .onConflictDoUpdate((r) => ({
      credited: r.credited + credit.amount,
      outstanding: r.outstanding + credit.amount,
      creditedUsd: usd(r.creditedUsd + amountUsd),
    }));
}

// ------------------------------------------------------------------ transfers

const counts = (holder: string) => holder !== ZERO_ADDRESS && holder !== DEAD_ADDRESS;

/**
 * One ERC-20 `Transfer` of a coin: the two balances, the holder count, and the coin's dead balance and market cap when
 * coins reach or leave 0x…dEaD. With `movesSupply` (a live transfer, outside the launch transaction's own mint) a mint
 * from or a burn to the zero address moves `totalSupply` too.
 */
export async function applyCoinTransfer(context: Ctx, coin: Hex, from: Address, to: Address, value: bigint, ts: number, movesSupply = false) {
  if (value === 0n || lc(from) === lc(to)) return;
  let holderDelta = 0;
  for (const [holder, delta] of [
    [lc(from), -value],
    [lc(to), value],
  ] as const) {
    if (holder === ZERO_ADDRESS) continue;
    const id = `${coin}-${holder}`;
    const prev = (await context.db.find(schema.coinBalance, { id }))?.amount ?? 0n;
    const amount = prev + delta;
    await context.db.insert(schema.coinBalance).values({ id, coin, holder, amount, updatedAt: ts }).onConflictDoUpdate({ amount, updatedAt: ts });
    if (counts(holder)) {
      if (prev <= 0n && amount > 0n) holderDelta += 1;
      if (prev > 0n && amount <= 0n) holderDelta -= 1;
    }
  }
  const deadDelta = (lc(to) === DEAD_ADDRESS ? value : 0n) - (lc(from) === DEAD_ADDRESS ? value : 0n);
  const supplyDelta = movesSupply ? (lc(from) === ZERO_ADDRESS ? value : 0n) - (lc(to) === ZERO_ADDRESS ? value : 0n) : 0n;
  if (holderDelta === 0 && deadDelta === 0n && supplyDelta === 0n) return;
  await context.db.update(schema.coin, { id: coin }).set((r) => {
    const supply = { totalSupply: r.totalSupply + supplyDelta, deadBalance: r.deadBalance + deadDelta };
    return {
      holders: Math.max(0, r.holders + holderDelta),
      ...(deadDelta !== 0n || supplyDelta !== 0n ? { ...supply, marketCapUsd: marketCapUsd(r.priceUsd, supply) } : {}),
    };
  });
}

// ------------------------------------------------------------------ escrow payouts

export type ClaimMeta = { txHash: Hex; logIndex: number; blockNumber: bigint; timestamp: number };

/**
 * `FeeEscrow.Claimed(recipient, currency, destination, amount)`: the escrow paid `recipient`'s whole balance of one
 * asset, which is everything the hook credited it across coins and kinds since its last payout. The amount is split
 * over the recipient's balance rows of that asset by what each has outstanding (in full when the payout covers them
 * all, which it does whenever every credit was indexed), one `coinFeeClaim` per coin and kind. The dead address
 * claiming a coin is that coin's burn reaching the dead address. Returns the number of claim rows written.
 */
export async function applyCoinClaim(context: Ctx, recipient: Address, asset: Address, destination: Address, amount: bigint, m: ClaimMeta): Promise<number> {
  if (amount === 0n) return 0;
  const who = lc(recipient);
  const what = lc(asset);
  const rows = (await context.db.sql.select().from(schema.coinFeeBalance).where(and(eq(schema.coinFeeBalance.recipient, who), eq(schema.coinFeeBalance.asset, what)))).sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  if (rows.length === 0) return 0;
  const parts = allocateClaim(
    rows.map((r) => r.outstanding),
    amount,
  );
  const ethUsd = await coinEthUsd(context, m.blockNumber);
  let written = 0;
  let claimedUsd = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const part = parts[i]!;
    if (part === 0n) continue;
    const c = await context.db.find(schema.coin, { id: row.coin });
    if (!c) continue;
    const amountUsd = coinAssetUsd(c, what, part, ethUsd);
    await context.db.insert(schema.coinFeeClaim).values({
      id: `${m.txHash}-${m.logIndex}-${row.coin}-${row.kind}`,
      coin: row.coin,
      recipient: who,
      destination: lc(destination),
      kind: row.kind,
      asset: what,
      amount: part,
      amountUsd,
      timestamp: m.timestamp,
      blockNumber: m.blockNumber,
      logIndex: m.logIndex,
      txHash: m.txHash,
    });
    await context.db.update(schema.coinFeeBalance, { id: row.id }).set((r) => ({
      claimed: r.claimed + part,
      outstanding: r.outstanding - part,
      claimedUsd: usd(r.claimedUsd + amountUsd),
    }));
    if (row.kind === 'burn' && what === row.coin && who === DEAD_ADDRESS) {
      await context.db.update(schema.coin, { id: row.coin }).set((r) => ({ burnedTotal: r.burnedTotal + part }));
    }
    claimedUsd += amountUsd;
    written += 1;
  }
  if (written > 0) await bumpCoinStats(context, m.timestamp, { feesClaimedUsd: claimedUsd });
  return written;
}
