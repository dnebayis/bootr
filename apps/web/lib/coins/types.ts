/**
 * Coins without an agent as the indexer serves them (apps/indexer/src/api/coin-routes.ts, `ponder.schema.ts` tables
 * `coin*`): `GET /coins/list` and `GET /coin/:id`. Big integers arrive as decimal strings. Only ETH and USDC pairs have
 * USD figures (`pairedPriced`); every other pair carries its figures in the paired token (`priceQuote`,
 * `volumeTotalQuote`, `feesTotalQuote`) and zero USD.
 */
import type { Address, Hex } from 'viem';
import type { TrendingStats } from '../types';

export type Coin = {
  id: Address;
  chainId: number;
  launcher: Address;
  name: string;
  symbol: string;
  image: string;
  /** The coin's metadata JSON as the chain has it now. */
  metadata: string;
  context: string;
  creator: Address;
  poolId: Hex;
  hook: Address;
  feeEscrow: Address;
  pairedToken: Address;
  pairedSymbol: string;
  pairedDecimals: number;
  pairedPriced: boolean;
  coinIsToken0: boolean;
  tickSpacing: number;
  /** Each side's tax, 1e6-based (15000 = 1.5%). */
  buyTaxBps: number;
  sellTaxBps: number;
  /** Shares of the pool left after the protocol fee, bps: the creator's burn and dividends, the platform's locked share. */
  burnShareBps: number;
  dividendShareBps: number;
  platformShareBps: number;
  /** The split of the buy tax in bps of the tax, summing to 10000. */
  protocolBps: number;
  platformBps: number;
  creatorBps: number;
  rewardsBps: number;
  burnBps: number;
  dividendBps: number;
  protocolRecipient: Address | null;
  platformRecipient: Address;
  minDividendHolding: string | null;
  dividendContract: Address | null;
  antiSnipe: boolean;
  metadataEditable: boolean;
  metadataLocked: boolean;
  metadataUpdatedAt: number | null;
  launchFeeWei: string;
  launchedAt: number;
  launchTx: Hex;
  totalSupply: string;
  priceWeth: number;
  priceQuote: number;
  priceUsd: number;
  marketCapUsd: number;
  liquidityUsd: number;
  volume24hUsd: number;
  volume7dUsd: number;
  fees24hUsd: number;
  change24hPct: number | null;
  trades24h: number;
  tradeCount: number;
  volumeTotalUsd: number;
  volumeTotalQuote: string;
  feesTotalUsd: number;
  feesTotalQuote: string;
  feesProtocolUsd: number;
  dividendsTotalUsd: number;
  burnedTotal: string;
  deadBalance: string;
  lastTradeAt: number | null;
  holders: number;
  /** Whether the launcher has recorded a private version of the coin. Once on it never goes off. */
  privacy: boolean;
  privacyWrapper: Address | null;
  privacyVault: Address | null;
  privacyEnabledAt: number | null;
  privacyAtLaunch: boolean;
  wrappedTotal: string;
  /**
   * Dollar figures for every pair with a price (`@bootr/shared/pair-prices`): the indexer's own on ETH and USDC pairs
   * (`source` `indexer`), the pair-token figures at the pair's price now on a feed-priced pair (`feed`), all null
   * without a price. Absent on an older indexer.
   */
  usd?: CoinUsd;
  /** On `/coins/trending` only. */
  trending?: TrendingStats;
};

export type CoinUsd = {
  source: 'indexer' | 'feed' | null;
  pairUsd: number | null;
  pairUsdAt: number | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  volumeTotalUsd: number | null;
  feesTotalUsd: number | null;
};

/** `composeCoinPrivacy`: the coin's privacy state. `enabled` false: every other field is null or zero. */
export type CoinPrivacy = {
  enabled: boolean;
  wrapper: Address | null;
  vault: Address | null;
  enabledAt: number | null;
  atLaunch: boolean | null;
  tx: Hex | null;
  /** Coins moved into private balances less coins moved out, as the private version's own events told them (raw). */
  wrappedTotal: string;
  /** The coin's balance of the vault: the backing on chain (raw); null without privacy. */
  vaultBalance: string | null;
  wraps: number;
  unwraps: number;
  privateTransfers: number;
  accounts: number;
};

export type CoinFeeSlotKind = 'platform' | 'creator' | 'recipient';
export type CoinFeeSlot = { slot: number; recipient: Address; admin: Address; weightBps: number; bps: number; kind: CoinFeeSlotKind | null };

export type CoinFeeKind = 'platform' | 'creator' | 'recipient' | 'burn' | 'dividend' | 'dividendRedirected' | 'protocol' | 'antiSnipe' | 'integrator';
export type CoinFees = { byKind: Record<CoinFeeKind, { creditedUsd: number; claimedUsd: number }>; toProtocolUsd: number };

export type CoinTrade = {
  id: string;
  coin: Address;
  trader: Address;
  side: 'buy' | 'sell';
  amountToken: string;
  amountPaired: string;
  priceQuote: number;
  priceUsd: number;
  valueUsd: number;
  feeQuote: string;
  feeToken: string;
  feeUsd: number;
  timestamp: number;
  blockNumber: string;
  logIndex: number;
  txHash: Hex;
};

/** `GET /coin/:id`. */
export type CoinDetail = { coin: Coin; privacy: CoinPrivacy; feeSlots: CoinFeeSlot[]; fees: CoinFees; trades: CoinTrade[]; readAt: number; indexedAt: number | null };

/** `GET /coins/list` and `GET /coins/trending`. */
export type CoinPage = { items: Coin[]; pageInfo: { endCursor: string | null; hasNextPage: boolean }; readAt?: number };

/** The chart's candle widths, as `GET /coin/:id/chart?interval=` takes them. */
export const CHART_INTERVAL_SECONDS = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14_400, '1d': 86_400 } as const;
export type CoinChartInterval = keyof typeof CHART_INTERVAL_SECONDS;

/** One candle of `GET /coin/:id/chart`: prices in the pair token, the same in dollars when the pair has a price. */
export type CoinCandle = { t: number; o: number; h: number; l: number; c: number; usd: { o: number; h: number; l: number; c: number } | null; volumeQuote: string; volumeUsd: number | null; trades: number };

/**
 * `GET /coin/:id/chart`. `usdAt`: `trade` when the dollars are each trade's own (ETH and USDC pairs), `now` when they are
 * the pair-token prices at the pair's price now, null when the pair has no dollar price.
 */
export type CoinChart = { coin: Address; interval: CoinChartInterval; pairedSymbol: string; pairUsd: number | null; usdAt: 'trade' | 'now' | null; candles: CoinCandle[]; readAt: number };

/** A row of `GET /coins/leaderboards/:board`. */
export type CoinBoardRow = { rank: number; value: number; coin: Pick<Coin, 'id' | 'name' | 'symbol' | 'image' | 'creator' | 'launchedAt' | 'pairedSymbol'> };

/** A row of `GET /coins/held/:owner`: a public balance (raw, 18 decimals) and its dollar value where the pair has a price. */
export type CoinHolding = { coin: Coin; balance: string; valueUsd: number | null };

export type CoinSort = 'bumped' | 'launched' | 'mcap' | 'volume24h' | 'holders';
export const COIN_SORTS: readonly { id: CoinSort; label: string }[] = [
  { id: 'bumped', label: 'Last traded' },
  { id: 'launched', label: 'Newest' },
  { id: 'mcap', label: 'Market cap' },
  { id: 'volume24h', label: 'Volume 24h' },
  { id: 'holders', label: 'Holders' },
];

/** `from` / `to`: launch time, unix seconds. */
export type CoinListFilters = { sort?: CoinSort; privacy?: boolean; creator?: string; from?: number; to?: number };
