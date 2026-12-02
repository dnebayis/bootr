/**
 * Swaps of the pools on Bootr's own launch hook, read from transaction receipts (no Ponder imports here).
 *
 * The signal is the hook, never the PoolManager: Ponder cannot filter the PoolManager's `Swap` by a pool id list that
 * grows with every launch, and unfiltered it is every Uniswap v4 swap on Base. Bootr's hook emits `Trade` once for
 * every swap of one of its pools, and only its own pools reach it, so the `LaunchHook:Trade` handler reads that
 * transaction's receipt and takes from it what belongs to that swap:
 *
 * - the PoolManager's `Swap` of the same pool, which comes just before it (the PoolManager emits it before it calls the
 *   hook's `afterSwap`): amounts, closing price, tick and liquidity;
 * - the hook's credits after it, up to the pool's next `Trade`: `ProtocolFeeCredited` and `AntiSnipeFeeCredited` (to
 *   the protocol's recipient), one `CreatorTaxCredited` per fee slot, `DividendTaxCredited` (to the coin's dividend
 *   tracker) or `DividendTaxRedirected` (to the protocol's recipient while no holder qualifies), `IntegratorTaxCredited`
 *   (never used by Bootr's launcher), all in the paired asset, and `BurnTaxCredited` in the coin.
 *
 * So one handler books one swap whole, in log order, with the exact tax: nothing is estimated from a rate.
 */
import { toEventSelector, type Address, type Hex } from 'viem';

import { LaunchFeeEscrowAbi, LaunchHookAbi } from '../../abis/LaunchSuite';
import { decodeLog, type AnyLog, type CoinSlotKind } from './coin-launch';
import { interpretSwap, toUnits, usd, type SwapView } from './price';
import { marketFields, quoteUsd, type MarketInput } from './quote';
import { poolManagerSwaps, type PoolSwap, type ReceiptLog } from './swaps';

const lc = <T extends string>(a: T) => a.toLowerCase() as T;

/** What a credit of the hook is for, before a slot credit is matched to its slot. */
export type HookCreditKind = 'slot' | 'burn' | 'dividend' | 'dividendRedirected' | 'protocol' | 'antiSnipe' | 'integrator';

/** One credit of the hook: `amount` of `asset` booked in the fee escrow for `recipient`. */
export type HookCredit = { logIndex: number; kind: HookCreditKind; poolId: Hex; recipient: Address; asset: Address; amount: bigint };

const CREDIT_KINDS: Record<string, HookCreditKind> = {
  CreatorTaxCredited: 'slot',
  BurnTaxCredited: 'burn',
  DividendTaxCredited: 'dividend',
  DividendTaxRedirected: 'dividendRedirected',
  ProtocolFeeCredited: 'protocol',
  AntiSnipeFeeCredited: 'antiSnipe',
  IntegratorTaxCredited: 'integrator',
};

/** One credit event of the hook, decoded; null for any other event. */
export function decodeHookCredit(eventName: string, args: Record<string, unknown>, logIndex: number): HookCredit | null {
  const kind = CREDIT_KINDS[eventName];
  if (!kind) return null;
  const base = { logIndex, kind, poolId: lc(args.poolId as Hex), amount: args.amount as bigint };
  // The burn names the coin and its sink, the dividend its tracker; every other credit a recipient and a currency.
  if (kind === 'burn') return { ...base, recipient: lc(args.sink as Address), asset: lc(args.token as Address) };
  if (kind === 'dividend') return { ...base, recipient: lc(args.dividend as Address), asset: lc(args.currency as Address) };
  return { ...base, recipient: lc(args.recipient as Address), asset: lc(args.currency as Address) };
}

/** One swap of a pool on the hook, as its receipt tells it. */
export type HookSwap = {
  /** Log index of the hook's `Trade`. */
  tradeLogIndex: number;
  poolId: Hex;
  /** `Trade.executor`: who called the PoolManager (a router). */
  executor: Address;
  /** The paired asset the quote-side tax was taken in (native ETH: the zero address). */
  quoteCurrency: Address;
  /** `Trade.quoteFeeAmount`: the whole quote-side tax of the swap, the protocol's cut and any anti-snipe surcharge included. */
  quoteFee: bigint;
  /** The PoolManager's `Swap` of this trade; null only if the receipt does not carry it. */
  swap: PoolSwap | null;
  /** The hook's credits of this swap, in log order. */
  credits: HookCredit[];
};

/**
 * Every swap the hook recorded in a receipt, in log order, each with its PoolManager `Swap` and its credits. A `Swap` of
 * a pool is taken by that pool's next `Trade`; a credit belongs to the pool's latest `Trade`. Logs of other contracts
 * (routers, the escrow's own `Credited`, other hooks) are passed over.
 */
export function hookSwaps(logs: readonly ReceiptLog[], a: { hook: string; poolManager: string }): HookSwap[] {
  const hook = lc(a.hook);
  const swaps = poolManagerSwaps(logs, a.poolManager);
  const out: HookSwap[] = [];
  const latest = new Map<string, HookSwap>();
  const taken = new Set<number>();
  for (const l of [...logs].sort((x, y) => x.logIndex - y.logIndex)) {
    if (lc(l.address) !== hook) continue;
    const ev = decodeLog(LaunchHookAbi, l as AnyLog);
    if (!ev) continue;
    if (ev.eventName === 'Trade') {
      const poolId = lc(ev.args.poolId as Hex);
      // The pool's last `Swap` before this log that no earlier `Trade` took.
      let swap: PoolSwap | null = null;
      for (const s of swaps) if (s.poolId === poolId && s.logIndex < l.logIndex && !taken.has(s.logIndex)) swap = s;
      if (swap) taken.add(swap.logIndex);
      const group: HookSwap = {
        tradeLogIndex: l.logIndex,
        poolId,
        executor: lc(ev.args.executor as Address),
        quoteCurrency: lc(ev.args.quoteCurrency as Address),
        quoteFee: ev.args.quoteFeeAmount as bigint,
        swap,
        credits: [],
      };
      out.push(group);
      latest.set(poolId, group);
      continue;
    }
    const credit = decodeHookCredit(ev.eventName, ev.args, l.logIndex);
    if (credit) latest.get(credit.poolId)?.credits.push(credit);
  }
  return out;
}

/** The burn tax of a swap, in the coin (the sum of its `BurnTaxCredited`). */
export function burnOf(g: Pick<HookSwap, 'credits'>): bigint {
  return g.credits.reduce((sum, c) => (c.kind === 'burn' ? sum + c.amount : sum), 0n);
}

/**
 * Which fee slot each `CreatorTaxCredited` of one swap pays. The event names the recipient, not the slot; the hook
 * credits the slots in order and skips a slot whose share rounds to zero, so each credit takes the next slot after the
 * previous one that pays its recipient. Null for a credit no slot matches (a recipient changed in this very
 * transaction, before the swap, with the update not applied yet: the caller books it without a slot).
 */
export function matchSlots<S extends { slot: number; recipient: string }>(credits: readonly HookCredit[], slots: readonly S[]): (S | null)[] {
  const ordered = [...slots].sort((x, y) => x.slot - y.slot);
  let from = 0;
  return credits.map((c) => {
    if (c.kind !== 'slot') return null;
    const i = ordered.findIndex((s, at) => at >= from && lc(s.recipient) === c.recipient);
    if (i < 0) return null;
    from = i + 1;
    return ordered[i]!;
  });
}

/** The fee kind a slot credit is booked under: the slot's kind, `recipient` for a credit no slot matched. */
export const slotCreditKind = (slot: { kind: string | null } | null): CoinSlotKind => (slot?.kind as CoinSlotKind | null | undefined) ?? 'recipient';

/** The columns of a coin that price one of its swaps. */
export type CoinMarket = MarketInput;

export type CoinSwapFigures = {
  view: SwapView;
  /** Price-derived fields of the coin at the swap's closing pool state. */
  market: ReturnType<typeof marketFields>;
  /** The pool's paired side in USD; 0 when the paired asset has no USD price here. */
  valueUsd: number;
  /** The quote-side tax (the paired asset) and the burn tax (the coin), exact. */
  feeQuote: bigint;
  feeToken: bigint;
  /** Both in USD at the swap's own prices. */
  feeUsd: number;
};

/**
 * Side, amounts, price, value and tax of one swap. `amountToken` and `amountPaired` are the pool's own amounts, as on
 * every other coin's trades: the tax is on top. The trader of a buy paid `amountPaired + feeQuote` and received
 * `amountToken - feeToken`; the trader of a sell paid `amountToken + feeToken` and received `amountPaired - feeQuote`.
 */
export function coinSwapFigures(c: CoinMarket, g: Pick<HookSwap, 'quoteFee' | 'credits'> & { swap: PoolSwap }, ethUsd: number): CoinSwapFigures {
  const s = g.swap;
  const view = interpretSwap(s.amount0, s.amount1, c.coinIsToken0);
  const market = marketFields({ ...c, sqrtPriceX96: s.sqrtPriceX96, poolLiquidity: s.liquidity }, ethUsd);
  const perQuote = quoteUsd(c.pairedSymbol, ethUsd);
  const valueUsd = usd(toUnits(view.amountPaired, c.pairedDecimals) * perQuote);
  const feeToken = burnOf(g);
  const feeUsd = usd(toUnits(g.quoteFee, c.pairedDecimals) * perQuote + toUnits(feeToken, 18) * market.priceUsd);
  return { view, market, valueUsd, feeQuote: g.quoteFee, feeToken, feeUsd };
}

const topic = (abi: readonly unknown[], name: string) => toEventSelector((abi as readonly { type: string; name?: string }[]).find((i) => i.type === 'event' && i.name === name)! as never);

/** topic0 of the hook and escrow events this path reads (pinned by coin-swaps.test.ts against a live receipt). */
export const HOOK_TOPICS = {
  Trade: topic(LaunchHookAbi, 'Trade'),
  ProtocolFeeCredited: topic(LaunchHookAbi, 'ProtocolFeeCredited'),
  AntiSnipeFeeCredited: topic(LaunchHookAbi, 'AntiSnipeFeeCredited'),
  CreatorTaxCredited: topic(LaunchHookAbi, 'CreatorTaxCredited'),
  BurnTaxCredited: topic(LaunchHookAbi, 'BurnTaxCredited'),
  DividendTaxCredited: topic(LaunchHookAbi, 'DividendTaxCredited'),
  DividendTaxRedirected: topic(LaunchHookAbi, 'DividendTaxRedirected'),
  IntegratorTaxCredited: topic(LaunchHookAbi, 'IntegratorTaxCredited'),
  FeeSlotRecipientUpdated: topic(LaunchHookAbi, 'FeeSlotRecipientUpdated'),
  FeeSlotAdminUpdated: topic(LaunchHookAbi, 'FeeSlotAdminUpdated'),
  Credited: topic(LaunchFeeEscrowAbi, 'Credited'),
  Claimed: topic(LaunchFeeEscrowAbi, 'Claimed'),
} as const;
