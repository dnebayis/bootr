/**
 * Mock mode's coins without an agent: a few seeded coins across the kinds of pair (ETH, USDC, a crypto token, a stock
 * token), with and without privacy, in the shapes the indexer serves (`lib/coins/types.ts`). A mock launch adds its
 * coin here. Nothing in this file is read against a chain.
 */
import { keccak256, toHex, type Address } from 'viem';
import { LAUNCH_PAIRS, type LaunchPair } from '@bootr/shared/launch-pairs';
import { INCO_WRAPPER_FACTORY } from '../abi/incoPrivacy';
import { poolIdOf } from '../swap/core';
import { MOCK_COIN_TERMS } from './launch';
import type { CoinFeeBalanceRow, CoinLauncherAdmin, LaunchFactoryAdmin, StartTickGap, StartTickHealth } from './admin';
import { coinTradeSplit, type CoinDefaults, type CoinTokenSettings } from './settings';
import type { Coin, CoinDetail, CoinFeeKind, CoinFeeSlot, CoinListFilters, CoinPage, CoinTrade } from './types';

const SUPPLY = 1_000_000_000n * 10n ** 18n;
const ETH_USD = 3000;
const DAY = 86_400;
const VAULT = '0x35a3000000000000000000000000000000007e55' as Address;

/** A stable address from a seed, ending in the factory's suffix like every real coin of the path. */
function mockAddress(seed: string, suffix = 'bbbb'): Address {
  return `0x${keccak256(toHex(seed)).slice(2, 38)}${suffix}` as Address;
}

const wallet = (seed: string) => `0x${keccak256(toHex(`wallet:${seed}`)).slice(2, 42)}` as Address;

type Seed = {
  name: string;
  symbol: string;
  pair: string;
  buyTaxPct: number;
  sellTaxPct: number;
  burnPct: number;
  dividendsPct: number;
  privacy: boolean;
  /** Market cap in dollars (priced pairs) or in the paired token. */
  cap: number;
  ageDays: number;
  holders: number;
  description: string;
};

const SEEDS: Seed[] = [
  { name: 'Quiet Ledger', symbol: 'QLED', pair: 'ETH', buyTaxPct: 1.5, sellTaxPct: 1.5, burnPct: 0, dividendsPct: 0, privacy: true, cap: 184_000, ageDays: 6, holders: 412, description: 'A plain coin with private balances switched on at launch.' },
  { name: 'Harbor', symbol: 'HRBR', pair: 'USDC', buyTaxPct: 2, sellTaxPct: 3, burnPct: 10, dividendsPct: 20, privacy: false, cap: 61_500, ageDays: 3, holders: 158, description: 'Paired with USDC. Holders with 10,000 coins or more earn dividends.' },
  { name: 'Sat Stack', symbol: 'SATS', pair: 'cbBTC', buyTaxPct: 1, sellTaxPct: 1, burnPct: 0, dividendsPct: 0, privacy: false, cap: 0.92, ageDays: 9, holders: 77, description: 'Trades against cbBTC.' },
  { name: 'Orchard', symbol: 'ORCH', pair: 'AAPLc', buyTaxPct: 1.5, sellTaxPct: 1.5, burnPct: 5, dividendsPct: 0, privacy: true, cap: 310, ageDays: 1, holders: 39, description: 'Trades against a stock token, with privacy.' },
  { name: 'Low Tide', symbol: 'TIDE', pair: 'ETH', buyTaxPct: 5, sellTaxPct: 5, burnPct: 30, dividendsPct: 0, privacy: false, cap: 9_400, ageDays: 0.2, holders: 12, description: 'A new coin with a burn.' },
  { name: 'Field Notes', symbol: 'NOTE', pair: 'USDC', buyTaxPct: 1, sellTaxPct: 1, burnPct: 0, dividendsPct: 0, privacy: true, cap: 27_800, ageDays: 14, holders: 96, description: 'Launched plain; its creator switched privacy on later.' },
];

function build(seed: Seed, i: number, now: number): CoinDetail {
  const pair = LAUNCH_PAIRS.find((p) => p.symbol === seed.pair) ?? LAUNCH_PAIRS[0]!;
  const priced = pair.symbol === 'ETH' || pair.symbol === 'USDC';
  const id = mockAddress(`coin:${seed.symbol}`);
  const creator = wallet(`creator:${seed.symbol}`);
  const terms = MOCK_COIN_TERMS;
  const shares = { platformBps: terms.defaults.platformShareBps, burnBps: Math.round(seed.burnPct * 100), dividendBps: Math.round(seed.dividendsPct * 100) };
  const split = coinTradeSplit(seed.buyTaxPct, shares, terms.policy);
  const ofTax = (pct: number) => Math.round((pct / seed.buyTaxPct) * 10_000);
  const protocolBps = ofTax(split.protocol);
  const platformBps = ofTax(split.platform);
  const burnBps = ofTax(split.burn);
  const dividendBps = ofTax(split.dividends);
  const creatorBps = 10_000 - protocolBps - platformBps - burnBps - dividendBps;
  const pairUsd = pair.symbol === 'ETH' ? ETH_USD : 1;
  const capUsd = priced ? seed.cap : 0;
  const priceQuote = priced ? seed.cap / pairUsd / 1e9 : seed.cap / 1e9;
  const priceUsd = priced ? seed.cap / 1e9 : 0;
  const launchedAt = Math.floor(now - seed.ageDays * DAY);
  const coinFirst = BigInt(id) < BigInt(pair.address);
  const key = { currency0: coinFirst ? id : pair.address, currency1: coinFirst ? pair.address : id, fee: 0, tickSpacing: 200, hooks: terms.hook };
  const volume24hUsd = priced ? Math.round(seed.cap * (0.08 + (i % 4) * 0.05)) : 0;
  const volumeQuote = seed.cap * 3.2;
  const wrappedTotal = seed.privacy ? (SUPPLY / 100n) * BigInt(3 + i) : 0n;
  const coin: Coin = {
    id,
    chainId: 8453,
    launcher: '0x00000000000000000000000000000000c01a0000',
    name: seed.name,
    symbol: seed.symbol,
    image: '',
    metadata: JSON.stringify({ description: seed.description, socialMediaUrls: [], auditUrls: [] }),
    context: JSON.stringify({ interface: 'Bootr', platform: 'bootr.fun', id: `mock-${seed.symbol.toLowerCase()}` }),
    creator,
    poolId: poolIdOf(key),
    hook: terms.hook,
    feeEscrow: '0x000000000000000000000000000000000000e5c0',
    pairedToken: pair.address,
    pairedSymbol: pair.symbol,
    pairedDecimals: pair.decimals,
    pairedPriced: priced,
    coinIsToken0: coinFirst,
    tickSpacing: 200,
    buyTaxBps: Math.round(seed.buyTaxPct * 10_000),
    sellTaxBps: Math.round(seed.sellTaxPct * 10_000),
    burnShareBps: shares.burnBps,
    dividendShareBps: shares.dividendBps,
    platformShareBps: shares.platformBps,
    protocolBps,
    platformBps,
    creatorBps,
    rewardsBps: 0,
    burnBps,
    dividendBps,
    protocolRecipient: terms.policy.protocolRecipient,
    platformRecipient: terms.defaults.platformRecipient,
    minDividendHolding: seed.dividendsPct > 0 ? (10_000n * 10n ** 18n).toString() : null,
    dividendContract: seed.dividendsPct > 0 ? wallet(`dividend:${seed.symbol}`) : null,
    antiSnipe: true,
    metadataEditable: i % 2 === 0,
    metadataLocked: false,
    metadataUpdatedAt: null,
    launchFeeWei: '0',
    launchedAt,
    launchTx: keccak256(toHex(`launch:${seed.symbol}`)),
    totalSupply: SUPPLY.toString(),
    priceWeth: priced ? priceUsd / ETH_USD : 0,
    priceQuote,
    priceUsd,
    marketCapUsd: capUsd,
    liquidityUsd: priced ? Math.round(seed.cap * 0.35) : 0,
    volume24hUsd,
    volume7dUsd: volume24hUsd * 5,
    fees24hUsd: Math.round(volume24hUsd * seed.buyTaxPct) / 100,
    change24hPct: priced ? [4.2, -3.1, 0, 12.6, -8.4, 1.1][i % 6]! : null,
    trades24h: 6 + i * 3,
    tradeCount: 40 + i * 17,
    volumeTotalUsd: priced ? seed.cap * 3.2 : 0,
    volumeTotalQuote: BigInt(Math.round((priced ? volumeQuote / pairUsd : volumeQuote) * 10 ** Math.min(pair.decimals, 8))).toString() + '0'.repeat(Math.max(0, pair.decimals - 8)),
    feesTotalUsd: priced ? (seed.cap * 3.2 * seed.buyTaxPct) / 100 : 0,
    feesTotalQuote: BigInt(Math.round((((priced ? volumeQuote / pairUsd : volumeQuote) * seed.buyTaxPct) / 100) * 10 ** Math.min(pair.decimals, 8))).toString() + '0'.repeat(Math.max(0, pair.decimals - 8)),
    feesProtocolUsd: priced ? (seed.cap * 3.2 * split.protocol) / 100 : 0,
    dividendsTotalUsd: priced ? (seed.cap * 3.2 * split.dividends) / 100 : 0,
    burnedTotal: '0',
    deadBalance: '0',
    lastTradeAt: launchedAt + Math.floor(seed.ageDays * DAY * 0.9),
    holders: seed.holders,
    privacy: seed.privacy,
    privacyWrapper: seed.privacy ? wallet(`private:${seed.symbol}`) : null,
    privacyVault: seed.privacy ? VAULT : null,
    privacyEnabledAt: seed.privacy ? (seed.symbol === 'NOTE' ? launchedAt + 4 * DAY : launchedAt) : null,
    privacyAtLaunch: seed.privacy && seed.symbol !== 'NOTE',
    wrappedTotal: wrappedTotal.toString(),
  };
  const feeSlots: CoinFeeSlot[] = [
    { slot: 0, recipient: terms.defaults.platformRecipient, admin: coin.launcher, weightBps: 0, bps: platformBps, kind: 'platform' },
    ...(creatorBps > 0 ? [{ slot: 1, recipient: creator, admin: creator, weightBps: 0, bps: creatorBps, kind: 'creator' as const }] : []),
  ];
  const trades: CoinTrade[] = Array.from({ length: 8 }, (_, n) => {
    const side = (n + i) % 3 === 0 ? ('sell' as const) : ('buy' as const);
    const coins = BigInt(120_000 + n * 37_500) * 10n ** 18n;
    const quote = Number(coins / 10n ** 18n) * priceQuote;
    return {
      id: `${id}-${n}`,
      coin: id,
      trader: wallet(`trader:${seed.symbol}:${n}`),
      side,
      amountToken: coins.toString(),
      amountPaired: BigInt(Math.round(quote * 10 ** Math.min(pair.decimals, 8))).toString() + '0'.repeat(Math.max(0, pair.decimals - 8)),
      priceQuote,
      priceUsd,
      valueUsd: priced ? quote * pairUsd : 0,
      feeQuote: '0',
      feeToken: '0',
      feeUsd: 0,
      timestamp: coin.lastTradeAt! - n * 1700,
      blockNumber: String(40_000_000 - n * 850),
      logIndex: n,
      txHash: keccak256(toHex(`trade:${seed.symbol}:${n}`)),
    };
  });
  const zero = { creditedUsd: 0, claimedUsd: 0 };
  const kinds: CoinFeeKind[] = ['platform', 'creator', 'recipient', 'burn', 'dividend', 'dividendRedirected', 'protocol', 'antiSnipe', 'integrator'];
  const byKind = Object.fromEntries(kinds.map((k) => [k, { ...zero }])) as Record<CoinFeeKind, { creditedUsd: number; claimedUsd: number }>;
  if (priced) {
    const vol = coin.volumeTotalUsd / 100;
    byKind.protocol.creditedUsd = vol * split.protocol;
    byKind.platform.creditedUsd = vol * split.platform;
    byKind.creator.creditedUsd = vol * split.creatorFunds;
    byKind.creator.claimedUsd = vol * split.creatorFunds * 0.6;
    byKind.dividend.creditedUsd = vol * split.dividends;
    byKind.burn.creditedUsd = vol * split.burn;
  }
  return {
    coin,
    privacy: seed.privacy
      ? { enabled: true, wrapper: coin.privacyWrapper, vault: VAULT, enabledAt: coin.privacyEnabledAt, atLaunch: coin.privacyAtLaunch, tx: coin.launchTx, wrappedTotal: coin.wrappedTotal, vaultBalance: coin.wrappedTotal, wraps: 9 + i, unwraps: 2 + i, privateTransfers: 4 * i, accounts: 6 + i }
      : { enabled: false, wrapper: null, vault: null, enabledAt: null, atLaunch: null, tx: null, wrappedTotal: '0', vaultBalance: null, wraps: 0, unwraps: 0, privateTransfers: 0, accounts: 0 },
    feeSlots,
    fees: { byKind, toProtocolUsd: byKind.protocol.creditedUsd },
    trades,
    readAt: Math.floor(now),
    indexedAt: Math.floor(now),
  };
}

let store: CoinDetail[] | null = null;

/** A decimal amount in an asset's raw units (at most eight decimals of precision, like the rest of this file). */
function rawUnits(amount: number, decimals: number): bigint {
  const shown = Math.min(decimals, 8);
  return BigInt(Math.round(amount * 10 ** shown)) * 10n ** BigInt(decimals - shown);
}

/** What a seeded creator has waiting, per kind of pair: a round amount in the paired asset. */
const CREATOR_OWED: Record<string, number> = { ETH: 0.0421, USDC: 18.5 };
/** The platform recipient's balance per paired asset, before any mock withdrawal. */
const PLATFORM_OWED: Record<string, number> = { ETH: 0.315, USDC: 126.4, cbBTC: 0.00042, AAPLc: 0.75 };

/**
 * Mock mode's fee escrow: one balance per (recipient, currency) as `owed(recipient, currency)` keeps it, across every
 * coin. Seeded with each seeded coin's creator (in its paired asset) and the platform recipient (in each paired asset).
 * A mock withdrawal empties one balance, as `claimFor` does.
 */
let ledger: Map<string, bigint> | null = null;
const ledgerKey = (recipient: string, currency: string) => `${recipient.toLowerCase()}-${currency.toLowerCase()}`;

function escrow(): Map<string, bigint> {
  if (!ledger) {
    ledger = new Map();
    for (const d of coins()) {
      const c = d.coin;
      const key = ledgerKey(c.creator, c.pairedToken);
      ledger.set(key, (ledger.get(key) ?? 0n) + rawUnits(CREATOR_OWED[c.pairedSymbol] ?? 1.25, c.pairedDecimals));
    }
    for (const [symbol, amount] of Object.entries(PLATFORM_OWED)) {
      const pair = LAUNCH_PAIRS.find((p) => p.symbol === symbol);
      if (pair) ledger.set(ledgerKey(MOCK_COIN_TERMS.defaults.platformRecipient, pair.address), rawUnits(amount, pair.decimals));
    }
  }
  return ledger;
}



function coins(): CoinDetail[] {
  if (!store) {
    const now = Date.now() / 1000;
    store = SEEDS.map((s, i) => build(s, i, now));
  }
  return store;
}

const SORT: Record<NonNullable<CoinListFilters['sort']>, (c: Coin) => number> = {
  bumped: (c) => c.lastTradeAt ?? c.launchedAt,
  launched: (c) => c.launchedAt,
  mcap: (c) => c.marketCapUsd,
  volume24h: (c) => c.volume24hUsd,
  holders: (c) => c.holders,
};

function stored(id: string): CoinDetail | undefined {
  return coins().find((d) => d.coin.id.toLowerCase() === id.toLowerCase());
}

export const mockCoins = {
  list(filters: CoinListFilters, after: string | null, limit: number): CoinPage {
    const by = SORT[filters.sort ?? 'bumped'];
    const all = coins()
      .map((d) => d.coin)
      .filter((c) => (filters.privacy === undefined || c.privacy === filters.privacy) && (!filters.creator || c.creator.toLowerCase() === filters.creator.toLowerCase()))
      .sort((a, b) => by(b) - by(a));
    const offset = after ? Number(after) : 0;
    const items = all.slice(offset, offset + limit);
    const hasNextPage = offset + limit < all.length;
    return { items, pageInfo: { endCursor: hasNextPage ? String(offset + limit) : null, hasNextPage } };
  },
  /** A fresh object each time, as a fetch would give: the stored one is changed in place by `update`. */
  detail(id: string): CoinDetail | null {
    const d = stored(id);
    return d ? { ...d } : null;
  },
  /** A mock launch: the coin appears in the list and on its page, as the indexer would show it a block later. */
  launch(input: { id: Address; creator: Address; name: string; symbol: string; image: string; metadata: string; context: string; settings: CoinTokenSettings }): Address {
    const s = input.settings;
    const pair = LAUNCH_PAIRS.find((p) => p.address.toLowerCase() === s.quoteToken.toLowerCase()) ?? LAUNCH_PAIRS[0]!;
    const base = build(
      { name: input.name, symbol: input.symbol, pair: pair.symbol, buyTaxPct: s.buyTaxBps / 10_000, sellTaxPct: s.sellTaxBps / 10_000, burnPct: s.burnBps / 100, dividendsPct: s.dividendBps / 100, privacy: s.privacy, cap: pair.symbol === 'ETH' ? 5_600 : pair.symbol === 'USDC' ? 4_000 : 1, ageDays: 0, holders: 1, description: '' },
      coins().length,
      Date.now() / 1000,
    );
    // The pool of the launched address, not of the seed the figures were built from.
    const coinFirst = BigInt(input.id) < BigInt(pair.address);
    const key = { currency0: coinFirst ? input.id : pair.address, currency1: coinFirst ? pair.address : input.id, fee: 0, tickSpacing: base.coin.tickSpacing, hooks: base.coin.hook };
    const coin: Coin = {
      ...base.coin,
      id: input.id,
      poolId: poolIdOf(key),
      coinIsToken0: coinFirst,
      creator: input.creator,
      image: input.image,
      metadata: input.metadata,
      context: input.context,
      antiSnipe: s.antiSnipe,
      metadataEditable: s.metadataEditable,
      tradeCount: 0,
      trades24h: 0,
      volume24hUsd: 0,
      volume7dUsd: 0,
      volumeTotalUsd: 0,
      volumeTotalQuote: '0',
      feesTotalUsd: 0,
      feesTotalQuote: '0',
      fees24hUsd: 0,
      change24hPct: null,
      lastTradeAt: null,
      wrappedTotal: '0',
    };
    const detail: CoinDetail = { ...base, coin, trades: [], privacy: { ...base.privacy, wrappedTotal: '0', vaultBalance: s.privacy ? '0' : null, wraps: 0, unwraps: 0, privateTransfers: 0, accounts: 0 } };
    coins().unshift(detail);
    return input.id;
  },
  /**
   * A holder's mock move (lib/coins/private/mock.ts), counted as the indexer would count the wrapper's events: a wrap
   * adds to the total kept private, a take out takes from it, a private send moves no total.
   */
  privacyMove(id: string, move: { kind: 'wrap' | 'unwrap' | 'transfer'; amount: bigint; newAccount: boolean }) {
    const d = stored(id);
    if (!d || !d.privacy.enabled) return;
    const p = d.privacy;
    const total = BigInt(p.wrappedTotal) + (move.kind === 'wrap' ? move.amount : move.kind === 'unwrap' ? -move.amount : 0n);
    const wrappedTotal = (total > 0n ? total : 0n).toString();
    d.privacy = {
      ...p,
      wrappedTotal,
      vaultBalance: wrappedTotal,
      wraps: p.wraps + (move.kind === 'wrap' ? 1 : 0),
      unwraps: p.unwraps + (move.kind === 'unwrap' ? 1 : 0),
      privateTransfers: p.privateTransfers + (move.kind === 'transfer' ? 1 : 0),
      accounts: p.accounts + (move.newAccount ? 1 : 0),
    };
    d.coin = { ...d.coin, wrappedTotal };
  },
  /** The mock fee escrow's `owed(recipient, currency)` (raw units; 0 for a balance never credited). */
  owed(recipient: string, currency: string): bigint {
    return escrow().get(ledgerKey(recipient, currency)) ?? 0n;
  },
  /** Mock mode's `claimFor(recipient, currency)`: pays the whole balance out (it reverts on zero on chain). */
  claim(recipient: string, currency: string): bigint {
    const amount = mockCoins.owed(recipient, currency);
    escrow().set(ledgerKey(recipient, currency), 0n);
    return amount;
  },
  /** Mock mode's `enablePrivacy`, and the creator's metadata edits. */
  update(id: string, patch: { privacy?: true; image?: string; metadata?: string; lock?: true }) {
    const d = stored(id);
    if (!d) return;
    const now = Math.floor(Date.now() / 1000);
    if (patch.privacy) {
      d.coin = { ...d.coin, privacy: true, privacyVault: VAULT, privacyWrapper: wallet(`private:${d.coin.symbol}`), privacyEnabledAt: now, privacyAtLaunch: false };
      d.privacy = { enabled: true, wrapper: d.coin.privacyWrapper, vault: VAULT, enabledAt: now, atLaunch: false, tx: null, wrappedTotal: '0', vaultBalance: '0', wraps: 0, unwraps: 0, privateTransfers: 0, accounts: 0 };
    }
    if (patch.image) d.coin = { ...d.coin, image: patch.image, metadataUpdatedAt: now };
    if (patch.metadata) d.coin = { ...d.coin, metadata: patch.metadata, metadataUpdatedAt: now };
    if (patch.lock) d.coin = { ...d.coin, metadataEditable: false, metadataLocked: true };
  },
};

// ------------------------------------------------------------------ the admin console

/** The mock owner of the coin launcher and the launch factory; the factory has a pending owner, so Accept ownership shows. */
const MOCK_OWNER = '0x00000000000000000000000000000000000000a1' as Address;
const MOCK_PENDING_OWNER = '0x000000000000000000000000000000000000e2e1' as Address;

type AdminState = { launcher: CoinLauncherAdmin; blocked: Set<string>; factory: LaunchFactoryAdmin };
let adminState: AdminState | null = null;

function adminStore(): AdminState {
  if (!adminState) {
    adminState = {
      launcher: {
        owner: MOCK_OWNER,
        pendingOwner: null,
        paused: false,
        defaults: { ...MOCK_COIN_TERMS.defaults },
        minPlatformBps: 1000,
        launchFeeWei: MOCK_COIN_TERMS.launchFeeWei,
        maxLaunchFeeWei: 5n * 10n ** 16n,
        wrapperFactory: INCO_WRAPPER_FACTORY,
        factory: MOCK_COIN_TERMS.factory,
        feeEscrow: '0x000000000000000000000000000000000000e5c0',
        maxRewardRows: 6,
        maxLockedShareBps: 5000,
        maxTaxCeilingBps: 100_000,
      },
      blocked: new Set([LAUNCH_PAIRS.find((p) => p.symbol === 'cbDOGE')!.address.toLowerCase()]),
      factory: { owner: MOCK_OWNER, pendingOwner: MOCK_PENDING_OWNER, priceUpdater: null, launchesEnabled: true, policy: { ...MOCK_COIN_TERMS.policy }, tickSpacing: 200 },
    };
  }
  return adminState;
}

/**
 * Mock mode's coin launcher and launch factory for the admin console: the deploy script's defaults, one blocked pair,
 * a pending owner on the factory, a last run of the start-tick mirror with one pair over the cap, and the indexer's
 * rows of the platform's and the protocol's shares. The owner's writes change this state, as the chain would.
 */
export const mockCoinAdmin = {
  launcher(): CoinLauncherAdmin {
    const l = adminStore().launcher;
    return { ...l, defaults: { ...l.defaults } };
  },
  blocked(): LaunchPair[] {
    const b = adminStore().blocked;
    return LAUNCH_PAIRS.filter((p) => b.has(p.address.toLowerCase()));
  },
  factory(): LaunchFactoryAdmin {
    return { ...adminStore().factory };
  },
  startTicks(nowMs = Date.now()): StartTickHealth {
    return { at: new Date(nowMs - 12 * 60_000).toISOString(), ran: true, dryRun: false, tracked: 457, equal: 452, planned: 3, updated: 3, capped: 1, misaligned: 0, unlisted: 1, failure: null, sourceQuietDays: 2 };
  },
  startTickGaps(): { gaps: StartTickGap[]; compared: number; differing: number; unread: number } {
    const pair = LAUNCH_PAIRS.find((p) => p.symbol === 'AAPLc') ?? LAUNCH_PAIRS[LAUNCH_PAIRS.length - 1]!;
    return { gaps: [{ pair, ours: -69_000, source: -65_400, move: 3_600 }], compared: 457, differing: 4, unread: 0 };
  },
  /** The indexer's `coinFeeBalance` rows of the two shares, one per seeded coin and share. */
  feeBalances(): CoinFeeBalanceRow[] {
    const terms = MOCK_COIN_TERMS;
    return coins().flatMap((d) => {
      const c = d.coin;
      const row = (kind: string, recipient: Address, usdAmount: number, claimedShare: number): CoinFeeBalanceRow => {
        const credited = rawUnits(c.pairedPriced ? usdAmount / (c.pairedSymbol === 'ETH' ? ETH_USD : 1) : 0.5, c.pairedDecimals);
        const claimed = (credited * BigInt(Math.round(claimedShare * 100))) / 100n;
        return { recipient, asset: c.pairedToken, coin: c.id, kind, credited: credited.toString(), claimed: claimed.toString(), outstanding: (credited - claimed).toString(), creditedUsd: usdAmount, claimedUsd: usdAmount * claimedShare };
      };
      return [row('platform', terms.defaults.platformRecipient, d.fees.byKind.platform.creditedUsd, 0.4), row('protocol', terms.policy.protocolRecipient, d.fees.byKind.protocol.creditedUsd, 0.25)];
    });
  },
  setPaused(paused: boolean) {
    adminStore().launcher.paused = paused;
  },
  setDefaults(d: CoinDefaults) {
    adminStore().launcher.defaults = { ...d };
  },
  setLaunchFee(wei: bigint) {
    adminStore().launcher.launchFeeWei = wei;
  },
  setWrapperFactory(wrapperFactory: Address | null) {
    adminStore().launcher.wrapperFactory = wrapperFactory;
  },
  setBlocked(quote: Address, blocked: boolean) {
    const b = adminStore().blocked;
    if (blocked) b.add(quote.toLowerCase());
    else b.delete(quote.toLowerCase());
  },
  acceptFactoryOwnership() {
    const f = adminStore().factory;
    if (f.pendingOwner) adminStore().factory = { ...f, owner: f.pendingOwner, pendingOwner: null };
  },
};
