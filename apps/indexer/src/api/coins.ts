/**
 * Pure parts of the routes for coins without an agent (`/coins/list`, `/coin/:id`, `/coin/:id/privacy`,
 * `/wallet/:address/privacy`): query parsing and the shapes the routes answer. The SQL lives in api/coin-routes.ts.
 * API code, so no new DATABASE_SCHEMA by itself.
 *
 * These routes read the `coin*` and `privacy*` tables only, and the routes of the agent coins (api/index.ts) read none
 * of them: a coin without an agent is in no list a reader of agent coins asks for (coins.test.ts holds both to that).
 */
import { COIN_FEE_KINDS, type CoinFeeKind } from '../lib/coin-launch';
import { usd } from '../lib/price';
import { parsePage } from './lists';

export type CoinSort = 'bumped' | 'launched' | 'mcap' | 'volume24h' | 'holders';
const SORTS: readonly CoinSort[] = ['bumped', 'launched', 'mcap', 'volume24h', 'holders'];

export type CoinFilters = {
  /** Lowercase address. */
  creator?: string;
  /** With (`true`) or without (`false`) a private version. */
  privacy?: boolean;
  /** The paired asset, lowercase address (native ETH: the zero address). */
  paired?: string;
  /** Launched at or after / at or before, unix s. */
  from?: number;
  to?: number;
};

export type CoinListQuery = { filters: CoinFilters; sort: CoinSort; limit: number; offset: number };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Unix seconds as the timestamp columns hold them (a 32-bit integer: a larger value would fail in the query). */
function unixParam(v: string | undefined): number | undefined | null {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 2_147_483_647 ? n : null;
}

/** The query of `/coins/list`, or the reason it is refused (answered as a 400). */
export function parseCoinList(q: Record<string, string | undefined>): CoinListQuery | string {
  const filters: CoinFilters = {};
  if (q.creator) {
    if (!ADDRESS.test(q.creator)) return 'creator must be an address';
    filters.creator = q.creator.toLowerCase();
  }
  if (q.paired) {
    if (!ADDRESS.test(q.paired)) return 'paired must be an address';
    filters.paired = q.paired.toLowerCase();
  }
  if (q.privacy !== undefined && q.privacy !== '') {
    if (q.privacy !== 'true' && q.privacy !== 'false') return 'privacy must be true or false';
    filters.privacy = q.privacy === 'true';
  }
  const from = unixParam(q.from);
  if (from === null) return 'from must be unix seconds';
  if (from !== undefined) filters.from = from;
  const to = unixParam(q.to);
  if (to === null) return 'to must be unix seconds';
  if (to !== undefined) filters.to = to;
  const sort = (q.sort || 'bumped') as CoinSort;
  if (!SORTS.includes(sort)) return `sort must be one of ${SORTS.join(', ')}`;
  return { filters, sort, ...parsePage(q) };
}

export const ACTIVITY_KINDS = ['wrap', 'unwrap', 'transfer'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** `kind` of `/coin/:id/privacy` and `/wallet/:address/privacy`: one activity kind, none for all, or the reason it is refused. */
export function parseActivityKind(v: string | undefined): { kind?: ActivityKind } | string {
  if (v === undefined || v === '') return {};
  return (ACTIVITY_KINDS as readonly string[]).includes(v) ? { kind: v as ActivityKind } : `kind must be one of ${ACTIVITY_KINDS.join(', ')}`;
}

/** The privacy columns of a `coin` row and its `privacyWrapper` row, as a coin page reads them. */
export type CoinPrivacyInput = {
  privacy: boolean;
  privacyWrapper: string | null;
  privacyVault: string | null;
  privacyEnabledAt: number | null;
  privacyAtLaunch: boolean;
  privacyTx: string | null;
  wrappedTotal: bigint;
  wraps: number;
  unwraps: number;
  privateTransfers: number;
};

/**
 * A coin's privacy state. `enabled` false: every other field is null or zero and the page shows nothing about privacy.
 * `wrappedTotal` is wraps less unwraps as the wrapper's events told them; `vaultBalance` is the coin's balance of the
 * vault, the backing on chain, which is at least that and more when coins were sent to the vault directly or wrapped
 * before the launcher recorded the wrapper (`wrapperCreatedByLauncher` false). `accounts` counts the addresses with any
 * public activity on the wrapper.
 */
export function composeCoinPrivacy(c: CoinPrivacyInput, wrapper: { wrapperFactory: string; created: boolean } | null, vaultBalance: bigint | null, accounts: number) {
  if (!c.privacy) {
    return { enabled: false, wrapper: null, vault: null, wrapperFactory: null, wrapperCreatedByLauncher: null, enabledAt: null, atLaunch: null, tx: null, wrappedTotal: 0n, vaultBalance: null, wraps: 0, unwraps: 0, privateTransfers: 0, accounts: 0 };
  }
  return {
    enabled: true,
    wrapper: c.privacyWrapper,
    vault: c.privacyVault,
    wrapperFactory: wrapper?.wrapperFactory ?? null,
    wrapperCreatedByLauncher: wrapper?.created ?? null,
    enabledAt: c.privacyEnabledAt,
    atLaunch: c.privacyAtLaunch,
    tx: c.privacyTx,
    wrappedTotal: c.wrappedTotal,
    vaultBalance,
    wraps: c.wraps,
    unwraps: c.unwraps,
    privateTransfers: c.privateTransfers,
    accounts,
  };
}

export type KindTotals = { creditedUsd: number; claimedUsd: number };

/**
 * A coin's tax by where it went, in USD at each event's prices: every kind of `coinFeeCredit` with what was credited
 * and what the escrow has paid out, zeros included so a page can show the whole split. `toProtocolUsd` is what reached
 * the protocol's recipient (the protocol share, anti-snipe surcharges and redirected dividends together).
 */
export function composeCoinFees(credited: readonly { kind: string; usd: number }[], claimed: readonly { kind: string; usd: number }[]) {
  const byKind = Object.fromEntries(COIN_FEE_KINDS.map((k) => [k, { creditedUsd: 0, claimedUsd: 0 }])) as Record<CoinFeeKind, KindTotals>;
  for (const r of credited) if (r.kind in byKind) byKind[r.kind as CoinFeeKind].creditedUsd = usd(Number(r.usd));
  for (const r of claimed) if (r.kind in byKind) byKind[r.kind as CoinFeeKind].claimedUsd = usd(Number(r.usd));
  return { byKind, toProtocolUsd: usd(byKind.protocol.creditedUsd + byKind.antiSnipe.creditedUsd + byKind.dividendRedirected.creditedUsd) };
}

/** One `privacyActivity` row. */
export type ActivityRow = { kind: string; account: string; counterparty: string; amount: bigint | null; disclosed: bigint | null };

/**
 * What a row of a wrapper's activity was for one address: it `wrapped` (received a private balance), `paid` (its coins
 * funded someone else's wrap), `unwrapped` (gave up private balance), `received` (the coins of someone else's unwrap, or
 * a private send), or `sent` (a private send). An address on both sides of a wrap or an unwrap did the thing itself.
 */
export type WalletRole = 'wrapped' | 'paid' | 'unwrapped' | 'received' | 'sent';

export function walletRole(row: Pick<ActivityRow, 'kind' | 'account' | 'counterparty'>, address: string): WalletRole | null {
  const a = address.toLowerCase();
  const mine = row.account === a;
  if (!mine && row.counterparty !== a) return null;
  if (row.kind === 'wrap') return mine ? 'wrapped' : 'paid';
  if (row.kind === 'unwrap') return mine ? 'unwrapped' : 'received';
  if (row.kind === 'transfer') return mine ? 'sent' : 'received';
  return null;
}

/**
 * An activity row as the routes answer it. `amount` is the public amount (wraps and unwraps); for a private send it is
 * null and `amountPublic` false, unless the amount was disclosed on chain later, in which case `amount` is that value
 * and `disclosed` true. Nothing here is derived or estimated.
 */
export function activityItem<R extends ActivityRow>(row: R, address?: string) {
  const { disclosed, ...rest } = row;
  const amount = row.amount ?? disclosed ?? null;
  return { ...rest, amount, amountPublic: amount !== null, disclosed: row.amount === null && disclosed !== null, ...(address ? { role: walletRole(row, address) } : {}) };
}

/** One `privacyAccount` row. */
export type AccountRow = { coin: string; wrappedIn: bigint; unwrappedOut: bigint; wraps: number; unwraps: number; transfersOut: number; transfersIn: number; firstAt: number; lastAt: number };
/** What a wallet page shows of a coin. */
export type WalletCoin = { id: string; name: string; symbol: string; image: string; priceUsd: number; pairedSymbol: string; privacyWrapper: string | null; privacyVault: string | null };

/**
 * The coins with privacy an address has a public record with, most recently active first: each with the coin's card,
 * the address's public coin balance (what it could wrap now) and its record. A private balance is not public and is not
 * here: `wrappedIn - unwrappedOut` is not it, because private sends move balances without an amount. `privateSends`
 * true says so for this address on this coin: it sent or received privately, so even the sign of that difference
 * means nothing.
 */
export function composeWalletCoins(accounts: readonly AccountRow[], coins: readonly WalletCoin[], balances: ReadonlyMap<string, bigint>) {
  const byId = new Map(coins.map((c) => [c.id, c]));
  return [...accounts]
    .sort((x, y) => y.lastAt - x.lastAt || (x.coin < y.coin ? -1 : 1))
    .flatMap((a) => {
      const coin = byId.get(a.coin);
      if (!coin) return [];
      return [
        {
          coin,
          balance: balances.get(a.coin) ?? 0n,
          wrappedIn: a.wrappedIn,
          unwrappedOut: a.unwrappedOut,
          wraps: a.wraps,
          unwraps: a.unwraps,
          transfersOut: a.transfersOut,
          transfersIn: a.transfersIn,
          privateSends: a.transfersOut + a.transfersIn > 0,
          firstAt: a.firstAt,
          lastAt: a.lastAt,
        },
      ];
    });
}
