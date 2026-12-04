'use client';

/**
 * The home grid's query: agent coins alone where a list has no plain coin (or plain coins are switched off), both kinds
 * merged otherwise (`lib/home-feed.ts`). Pages carry the merge cursor, so "Load more" continues both sources.
 */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { plainCoinsOn } from './coins/feature';
import { fetchCoinBoard, fetchCoins, fetchCoinsTrending } from './coins/indexer';
import { agentItem, mergeOrder, mergePage, mergeSort, plainSourceOf, type FeedItem, type MergeCursor } from './home-feed';
import { fetchLeaderboard, fetchTokens, PAGE_SIZE, qk } from './indexer';
import { mergeBoard, PLAIN_BOARDS } from './leaderboards';
import type { TokenFilters } from './token-filters';
import type { BoardId, BoardPeriod, TokenTab } from './types';

type FeedPage = { items: FeedItem[]; next: MergeCursor | string | null };

const NOTHING = { items: [], pageInfo: { endCursor: null, hasNextPage: false } };

/**
 * A plain-coin read that failed counts as no plain coin rather than failing the list: the agent coins, which most of the
 * site is about, still show. The next refetch asks again.
 */
async function plainOrNothing<T extends { items: unknown[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } }>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (err) {
    console.warn('[home] plain coins did not load', err);
    return NOTHING as unknown as T;
  }
}

/** The home grid of a tab with filters: `{pages: [{items: FeedItem[]}]}`. */
export function useHomeFeed(tab: TokenTab, filters: TokenFilters) {
  const plain = plainCoinsOn ? plainSourceOf(tab, filters) : null;
  return useInfiniteQuery({
    queryKey: [...qk.tokenFeed(tab, filters), plain ? 'with-plain' : 'agents'],
    queryFn: async ({ pageParam }): Promise<FeedPage> => {
      if (!plain) {
        const page = await fetchTokens(tab, pageParam as string | null, PAGE_SIZE, filters);
        return { items: page.items.map(agentItem), next: page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null };
      }
      const { items, next } = await mergePage(
        pageParam as MergeCursor | null,
        (after) => fetchTokens(tab, after, PAGE_SIZE, filters),
        (after) => plainOrNothing(plain.trending ? fetchCoinsTrending(plain.filters, after, PAGE_SIZE) : fetchCoins(plain.filters, after, PAGE_SIZE)),
        mergeOrder(mergeSort(tab, filters)),
        PAGE_SIZE,
      );
      return { items, next };
    },
    initialPageParam: null as MergeCursor | string | null,
    getNextPageParam: (last) => last.next ?? undefined,
    // Plain coins have no stream hints: a list that shows them asks again by itself.
    ...(plain ? { refetchInterval: 30_000 } : {}),
  });
}

/** A leaderboard, with plain coins merged in on the boards they take part in (volume and holders). */
export function useBoard(board: BoardId, period: BoardPeriod) {
  const plain = plainCoinsOn && PLAIN_BOARDS.includes(board);
  return useQuery({
    queryKey: [...qk.leaderboard(board, period), plain ? 'with-plain' : 'agents'],
    queryFn: async () => {
      if (!plain) return fetchLeaderboard(board, period);
      const [agents, coins] = await Promise.all([
        fetchLeaderboard(board, period),
        // As in the lists: a failed plain read leaves the agent board as it is.
        fetchCoinBoard(board as 'volume' | 'holders', period).catch((err: unknown) => {
          console.warn('[leaderboards] plain coins did not load', err);
          return { ranked: 0, unknown: 0, items: [] };
        }),
      ]);
      return mergeBoard(agents, coins);
    },
    staleTime: 15_000,
    refetchInterval: 60_000,
    retry: 1,
  });
}
