/**
 * Coins without an agent as the indexer serves them (apps/indexer/src/api/coin-routes.ts, `ponder.schema.ts` tables
 * `coin*`): `GET /coins/list` and `GET /coin/:id`. Big integers arrive as decimal strings. Only ETH and USDC pairs have
 * USD figures (`pairedPriced`); every other pair carries its figures in the paired token (`priceQuote`,
 * `volumeTotalQuote`, `feesTotalQuote`) and zero USD.
 */
import type { Address, Hex } from 'viem';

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

/** `GET /coins/list`. */
export type CoinPage = { items: Coin[]; pageInfo: { endCursor: string | null; hasNextPage: boolean }; readAt?: number };

export type CoinSort = 'bumped' | 'launched' | 'mcap' | 'volume24h' | 'holders';
export const COIN_SORTS: readonly { id: CoinSort; label: string }[] = [
  { id: 'bumped', label: 'Last traded' },
  { id: 'launched', label: 'Newest' },
  { id: 'mcap', label: 'Market cap' },
  { id: 'volume24h', label: 'Volume 24h' },
  { id: 'holders', label: 'Holders' },
];

export type CoinListFilters = { sort?: CoinSort; privacy?: boolean; creator?: string };
