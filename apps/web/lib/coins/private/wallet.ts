/**
 * The wallet page's data: the indexer's `GET /wallet/:address/privacy` (apps/indexer/src/api/coin-routes.ts,
 * `composeWalletCoins` and `activityItem`) and how it is shown. Everything in it is public: per coin, what the address
 * moved in, took out and how many private sends it made and received; per row of history, what happened with the
 * amount where the chain shows one and "hidden" where it does not. A private balance is never here: only its owner can
 * read it, through Inco, on request. No React, no env.
 */
import type { Address, Hex } from 'viem';
import { shortAddr } from '../../format';
import { HOLDER_COPY } from '../privacy-copy';
import { coinAmountLabel } from './amounts';

/** What a row of activity was for the address (the indexer's `walletRole`). */
export type WalletRole = 'wrapped' | 'paid' | 'unwrapped' | 'received' | 'sent';

export type WalletPrivacyCoin = {
  coin: { id: Address; name: string; symbol: string; image: string; priceUsd: number; pairedSymbol: string; privacyWrapper: Address | null; privacyVault: Address | null };
  /** The address's public balance of the coin (raw). */
  balance: string;
  wrappedIn: string;
  unwrappedOut: string;
  wraps: number;
  unwraps: number;
  transfersOut: number;
  transfersIn: number;
  privateSends: boolean;
  firstAt: number;
  lastAt: number;
};

export type WalletPrivacyActivity = {
  id: string;
  coin: Address;
  wrapper: Address;
  kind: 'wrap' | 'unwrap' | 'transfer';
  account: Address;
  counterparty: Address;
  /** The public amount (raw), or null for a private send whose amount was never made public. */
  amount: string | null;
  handle: Hex | null;
  amountPublic: boolean;
  /** True when a private send's amount was made public on chain later. */
  disclosed: boolean;
  txFrom: Address;
  timestamp: number;
  blockNumber: string;
  logIndex: number;
  txHash: Hex;
  role: WalletRole | null;
};

export type WalletPrivacy = {
  address: Address;
  readAt: number;
  coins: WalletPrivacyCoin[];
  history: { items: WalletPrivacyActivity[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } };
};

function big(v: string | null | undefined): bigint {
  try {
    return BigInt(v ?? '0');
  } catch {
    return 0n;
  }
}

/** One coin's row on the wallet page: its public totals. */
export type WalletCoinRow = {
  id: Address;
  name: string;
  symbol: string;
  image: string;
  /** The coin's private version, for the owner's balance reading. */
  wrapper: Address | null;
  movedIn: string;
  takenOut: string;
  sent: number;
  received: number;
  privateSends: string;
  publicBalance: string;
  lastAt: number;
};

export function walletCoinRows(w: Pick<WalletPrivacy, 'coins'>): WalletCoinRow[] {
  return w.coins.map((c) => ({
    id: c.coin.id,
    name: c.coin.name,
    symbol: c.coin.symbol,
    image: c.coin.image,
    wrapper: c.coin.privacyWrapper,
    movedIn: `${coinAmountLabel(big(c.wrappedIn))} $${c.coin.symbol}`,
    takenOut: `${coinAmountLabel(big(c.unwrappedOut))} $${c.coin.symbol}`,
    sent: c.transfersOut,
    received: c.transfersIn,
    privateSends: HOLDER_COPY.wallet.sendsCount(c.transfersOut, c.transfersIn),
    publicBalance: `${coinAmountLabel(big(c.balance))} $${c.coin.symbol}`,
    lastAt: c.lastAt,
  }));
}

/** One row of public history, as shown. */
export type WalletHistoryRow = {
  id: string;
  coin: Address;
  symbol: string;
  timestamp: number;
  /** What happened, for this address, with the other party shortened. */
  label: string;
  /** "1,000 $QLED", or "hidden". */
  amount: string;
  hidden: boolean;
  /** A private send's amount someone later made public on chain. */
  madePublic: boolean;
  /** The other address of the row, when there is one. */
  other: Address | null;
  txHash: Hex;
};

const H = HOLDER_COPY.history;

/** The row's other party for this address: who paid, who received, who sent. */
export function otherParty(a: Pick<WalletPrivacyActivity, 'account' | 'counterparty' | 'role'>): Address | null {
  switch (a.role) {
    case 'wrapped':
    case 'unwrapped':
    case 'sent':
      return a.counterparty;
    case 'paid':
    case 'received':
      return a.account;
    default:
      return null;
  }
}

export function historyLabel(a: Pick<WalletPrivacyActivity, 'kind' | 'account' | 'counterparty' | 'role'>): string {
  const other = otherParty(a);
  const who = other ? shortAddr(other, 6, 4) : '';
  const self = a.account.toLowerCase() === a.counterparty.toLowerCase();
  switch (a.role) {
    case 'wrapped':
      return self ? H.keptPrivate : H.keptPrivateBy(who);
    case 'paid':
      return H.paidFor(who);
    case 'unwrapped':
      return self ? H.tookOut : H.tookOutTo(who);
    case 'received':
      return a.kind === 'unwrap' ? H.takenOutBy(who) : H.received(who);
    case 'sent':
      return H.sent(who);
    default:
      return a.kind;
  }
}

export function walletHistoryRows(w: Pick<WalletPrivacy, 'coins' | 'history'>, symbols: ReadonlyMap<string, string> = new Map()): WalletHistoryRow[] {
  const byCoin = new Map(w.coins.map((c) => [c.coin.id.toLowerCase(), c.coin.symbol]));
  return w.history.items.map((a) => {
    const symbol = byCoin.get(a.coin.toLowerCase()) ?? symbols.get(a.coin.toLowerCase()) ?? '';
    const hidden = !a.amountPublic || a.amount === null;
    return {
      id: a.id,
      coin: a.coin,
      symbol,
      timestamp: a.timestamp,
      label: historyLabel(a),
      amount: hidden ? HOLDER_COPY.wallet.hidden : `${coinAmountLabel(big(a.amount))}${symbol ? ` $${symbol}` : ''}`,
      hidden,
      madePublic: !hidden && a.disclosed,
      other: otherParty(a),
      txHash: a.txHash,
    };
  });
}

/** Whether the page belongs to the connected wallet: only then can it show private balances. */
export function isOwnWallet(pageAddress: string | null | undefined, connected: string | null | undefined): boolean {
  return !!pageAddress && !!connected && pageAddress.toLowerCase() === connected.toLowerCase();
}
