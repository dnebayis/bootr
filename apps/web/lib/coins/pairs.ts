/**
 * The pair picker of a coin without an agent: what a coin can trade against. The list is data
 * (`@bootr/shared/launch-pairs`: ETH, USDC, the other crypto tokens, the stock tokens); what is offered is the pairs with
 * a dollar price (`PRICED_LAUNCH_PAIRS`) less what the chain says is closed: a pair the launcher's owner has blocked
 * (`blockedQuote`) or the factory no longer has (`quoteConfig(pair).registered` false). No React and no env.
 */
import { zeroAddress } from 'viem';
import { LAUNCH_PAIRS, type LaunchPair, type LaunchPairKind } from '@bootr/shared/launch-pairs';
import { isPricedPair } from '@bootr/shared/pair-prices';

export type { LaunchPair, LaunchPairKind };

/**
 * The pairs a new coin may be launched on: the list less every pair without a reliable dollar price on Base
 * (`@bootr/shared/pair-prices`, the same list the indexer prices coins with). A coin already launched on another pair
 * keeps working; `pairByAddress` still finds its pair.
 */
export const PRICED_LAUNCH_PAIRS: readonly LaunchPair[] = LAUNCH_PAIRS.filter((p) => isPricedPair(p.address));

/** The picker's groups, in the order they are shown. ETH and USDC lead the list on their own. */
export type PairGroupId = 'main' | 'crypto' | 'stock';
export const PAIR_GROUP_LABEL: Record<PairGroupId, string> = { main: 'ETH and USDC', crypto: 'Crypto tokens', stock: 'Stock tokens' };
const GROUP_ORDER: readonly PairGroupId[] = ['main', 'crypto', 'stock'];

export const ETH_PAIR: LaunchPair = LAUNCH_PAIRS[0]!;

const lc = (a: string) => a.toLowerCase();
const BY_ADDRESS = new Map(LAUNCH_PAIRS.map((p) => [lc(p.address), p]));

/** The pair at this address (any case), or null for one the list does not have. */
export function pairByAddress(address: string | null | undefined): LaunchPair | null {
  return address ? (BY_ADDRESS.get(lc(address)) ?? null) : null;
}

export function isEthPair(pair: Pick<LaunchPair, 'address'>): boolean {
  return lc(pair.address) === zeroAddress;
}

/** ETH and USDC are the two pairs with a dollar price everywhere on the site; they get the first group. */
export function pairGroupOf(pair: LaunchPair): PairGroupId {
  if (isEthPair(pair) || pair.symbol === 'USDC') return 'main';
  return pair.kind;
}

/**
 * What the chain said about one pair. A read that failed says nothing: the pair stays offered, and the launcher's own
 * check when the launch is simulated has the last word (`QuoteBlocked`, `QuoteNotRegistered`).
 */
export type PairState = {
  blocked?: boolean;
  registered?: boolean;
  /** The start tick the factory opens a new coin of this pair at (`quoteConfig(pair).startTickToken0Frame`), when registered. */
  startTick?: number;
};
export type PairStates = ReadonlyMap<string, PairState>;

/** True for a pair with a dollar price, unless a read that succeeded says it is blocked on the launcher or gone from the factory. */
export function pairOffered(pair: Pick<LaunchPair, 'address'>, states: PairStates | null | undefined): boolean {
  const s = states?.get(lc(pair.address));
  return isPricedPair(pair.address) && !(s?.blocked === true || s?.registered === false);
}

/** The states map from the two reads per pair, in the order of `pairs`: `[blockedQuote, quoteConfig]` for each. */
export function pairStatesFrom(
  pairs: readonly Pick<LaunchPair, 'address'>[],
  results: readonly ({ status: 'success'; result: unknown } | { status: 'failure'; error?: unknown })[],
): Map<string, PairState> {
  const out = new Map<string, PairState>();
  pairs.forEach((p, i) => {
    const blocked = results[i * 2];
    const config = results[i * 2 + 1];
    const state: PairState = {};
    if (blocked?.status === 'success') state.blocked = blocked.result === true;
    if (config?.status === 'success') {
      const [registered, , startTick] = config.result as readonly [boolean, number, number];
      state.registered = registered === true;
      if (state.registered) state.startTick = Number(startTick);
    }
    out.set(lc(p.address), state);
  });
  return out;
}

/** How many reads answered: 0 means the chain said nothing at all (a wrong network, a launcher that is not there). */
export function pairReadsAnswered(states: PairStates | null | undefined): number {
  let n = 0;
  for (const s of states?.values() ?? []) if (s.blocked !== undefined || s.registered !== undefined) n++;
  return n;
}

/** Case-insensitive search over symbol, name and address; an empty query matches everything. */
export function pairMatches(pair: LaunchPair, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return pair.symbol.toLowerCase().includes(q) || pair.name.toLowerCase().includes(q) || (q.startsWith('0x') && lc(pair.address).startsWith(q));
}

export type PairGroup = { id: PairGroupId; label: string; pairs: LaunchPair[]; total: number };

/**
 * The picker's content: the offered pairs that match `query`, grouped, ETH first. Within a group the list's own order
 * holds (USDC after ETH, the stock tokens by ticker), except that a symbol starting with the query comes before one
 * that only contains it. `limit` caps each group; `total` is the count before the cap.
 */
export function pairGroups(query: string, states?: PairStates | null, opts: { limit?: number; pairs?: readonly LaunchPair[] } = {}): PairGroup[] {
  const q = query.trim().toLowerCase();
  const all = (opts.pairs ?? PRICED_LAUNCH_PAIRS).filter((p) => pairOffered(p, states) && pairMatches(p, q));
  return GROUP_ORDER.map((id) => {
    let pairs = all.filter((p) => pairGroupOf(p) === id);
    if (q) {
      const starts = pairs.filter((p) => p.symbol.toLowerCase().startsWith(q));
      pairs = [...starts, ...pairs.filter((p) => !starts.includes(p))];
    }
    return { id, label: PAIR_GROUP_LABEL[id], total: pairs.length, pairs: opts.limit ? pairs.slice(0, opts.limit) : pairs };
  }).filter((g) => g.total > 0);
}

/** The offered pairs in list order (ETH first), for a default and for "is the chosen pair still offered". */
export function offeredPairs(states?: PairStates | null, pairs: readonly LaunchPair[] = PRICED_LAUNCH_PAIRS): LaunchPair[] {
  return pairs.filter((p) => pairOffered(p, states));
}
