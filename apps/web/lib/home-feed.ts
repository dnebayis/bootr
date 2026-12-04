/**
 * The home lists with both kinds of coin: agent coins (the indexer's agent routes) and plain coins (its `/coins/*`
 * routes, which no agent reads) merged in the web, page by page, by the tab's own sort key. Each source keeps its own
 * cursor; a coin is only placed once the other source has shown what could come before it, so paging never skips or
 * repeats a coin. No React and no env: the fetchers are handed in.
 *
 * Which lists take plain coins: Newest, Trending and Market cap (and any sort chosen in the filters). Graduated and
 * Active do not: graduation is a milestone the indexer records for agent coins only, and Active lists awake agents.
 */
import type { Coin, CoinListFilters, CoinSort } from './coins/types';
import { coinDollars } from './coins/view';
import { dayEndUnix, dayStartUnix, type TokenFilters, type TokenSortKey } from './token-filters';
import type { Token, TokenTab } from './types';

export type FeedItem = { kind: 'agent'; id: string; lastTradeAt: number | null; token: Token } | { kind: 'plain'; id: string; lastTradeAt: number | null; coin: Coin };

export type SourcePage<T> = { items: T[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } };

type SourceState<T> = { after: string | null; done: boolean; buffer: T[] };
/** Where each source stands after a merged page: its next cursor and what it served that was not placed yet. */
export type MergeCursor = { agent: SourceState<Token>; plain: SourceState<Coin> };

/** The order of a merged list: a key per item compared largest first, element by element. */
export type MergeOrder = { agent: (t: Token) => number[]; plain: (c: Coin) => number[] };

const NONE = -Infinity;
const bumped = (x: { lastTradeAt?: number | null; launchedAt: number }) => [x.lastTradeAt ?? x.launchedAt, x.launchedAt];

/** The sort a merged list follows: the one in the filters, else the tab's own. */
export function mergeSort(tab: TokenTab, filters: TokenFilters): TokenSortKey | 'trending' {
  if (tab === 'trending') return 'trending';
  return filters.sort ?? (tab === 'mcap' ? 'mcap' : 'bumped');
}

/**
 * The key of each sort, alike for both kinds and in dollars where it is a dollar figure: an agent coin's market cap and
 * 24 h volume are the indexer's, a plain coin's come from its `usd` block (every pair with a price). A plain coin
 * without a dollar figure sorts last, where the indexer puts it.
 */
export function mergeOrder(sort: TokenSortKey | 'trending'): MergeOrder {
  switch (sort) {
    case 'trending':
      return { agent: (t) => [t.trending?.score ?? NONE, t.trending?.traders ?? NONE], plain: (c) => [c.trending?.score ?? NONE, c.trending?.traders ?? NONE] };
    case 'launched':
      return { agent: (t) => [t.launchedAt], plain: (c) => [c.launchedAt] };
    case 'mcap':
      return { agent: (t) => [t.marketCapUsd], plain: (c) => [coinDollars(c)?.marketCapUsd ?? NONE] };
    case 'volume24h':
      return { agent: (t) => [t.volume24hUsd], plain: (c) => [coinDollars(c)?.volume24hUsd ?? NONE] };
    case 'holders':
      return { agent: (t) => [t.holders], plain: (c) => [c.holders] };
    case 'bumped':
      return { agent: bumped, plain: bumped };
  }
}

/** Whether a list shows plain coins, and the query of their source when it does. */
export function plainSourceOf(tab: TokenTab, filters: TokenFilters): { trending: boolean; filters: CoinListFilters } | null {
  if (tab === 'graduated' || tab === 'active') return null;
  // A launch path or "with an agent" names agent coins only.
  if (filters.path || filters.agent === 'yes') return null;
  const sort = mergeSort(tab, filters);
  return {
    trending: sort === 'trending',
    filters: {
      ...(sort === 'trending' ? {} : { sort: sort as CoinSort }),
      ...(filters.creator ? { creator: filters.creator } : {}),
      ...(filters.from ? { from: dayStartUnix(filters.from) } : {}),
      ...(filters.to ? { to: dayEndUnix(filters.to) } : {}),
    },
  };
}

/** Largest first, element by element; equal keys keep the agent coin first. */
export function compareKeys(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? NONE;
    const y = b[i] ?? NONE;
    if (x !== y) return x > y ? -1 : 1;
  }
  return 0;
}

const fresh = <T>(): SourceState<T> => ({ after: null, done: false, buffer: [] });

export const agentItem = (t: Token): FeedItem => ({ kind: 'agent', id: t.id.toLowerCase(), lastTradeAt: t.lastTradeAt ?? null, token: t });
export const plainItem = (c: Coin): FeedItem => ({ kind: 'plain', id: c.id.toLowerCase(), lastTradeAt: c.lastTradeAt ?? null, coin: c });

/**
 * One merged page of up to `size` coins. A source is asked for its next page whenever its buffer is empty and it has
 * more; the head of the two buffers that sorts first is placed next. A source that has no more and an empty buffer
 * simply stops competing. `next` is null when both are done and nothing is left over.
 */
export async function mergePage(
  cursor: MergeCursor | null,
  fetchAgent: (after: string | null) => Promise<SourcePage<Token>>,
  fetchPlain: (after: string | null) => Promise<SourcePage<Coin>>,
  order: MergeOrder,
  size: number,
): Promise<{ items: FeedItem[]; next: MergeCursor | null }> {
  const agent: SourceState<Token> = cursor ? { ...cursor.agent, buffer: [...cursor.agent.buffer] } : fresh();
  const plain: SourceState<Coin> = cursor ? { ...cursor.plain, buffer: [...cursor.plain.buffer] } : fresh();
  const fill = async <T>(s: SourceState<T>, read: (after: string | null) => Promise<SourcePage<T>>) => {
    if (s.buffer.length > 0 || s.done) return;
    const page = await read(s.after);
    s.buffer.push(...page.items);
    s.after = page.pageInfo.endCursor;
    // An empty page ends the source too: asking again would ask for the same nothing.
    s.done = !page.pageInfo.hasNextPage || !page.pageInfo.endCursor || page.items.length === 0;
  };
  const items: FeedItem[] = [];
  while (items.length < size) {
    await Promise.all([fill(agent, fetchAgent), fill(plain, fetchPlain)]);
    const a = agent.buffer[0];
    const p = plain.buffer[0];
    if (!a && !p) break;
    if (a && (!p || compareKeys(order.agent(a), order.plain(p)) <= 0)) items.push(agentItem(agent.buffer.shift()!));
    else items.push(plainItem(plain.buffer.shift()!));
  }
  const more = agent.buffer.length > 0 || plain.buffer.length > 0 || !agent.done || !plain.done;
  return { items, next: more ? { agent, plain } : null };
}
