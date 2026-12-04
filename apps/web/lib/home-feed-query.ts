'use client';

/**
 * The home grid's query: agent coins alone where a list has no plain coin (or plain coins are switched off), both kinds
 * merged otherwise (`lib/home-feed.ts`). Pages carry the merge cursor, so "Load more" continues both sources.
 */
import { useInfiniteQuery } from '@tanstack/react-query';
import { plainCoinsOn } from './coins/feature';
import { fetchCoins, fetchCoinsTrending } from './coins/indexer';
import { agentItem, mergeOrder, mergePage, mergeSort, plainSourceOf, type FeedItem, type MergeCursor } from './home-feed';
import { fetchTokens, PAGE_SIZE, qk } from './indexer';
import type { TokenFilters } from './token-filters';
import type { TokenTab } from './types';

type FeedPage = { items: FeedItem[]; next: MergeCursor | string | null };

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
        (after) => (plain.trending ? fetchCoinsTrending(plain.filters, after, PAGE_SIZE) : fetchCoins(plain.filters, after, PAGE_SIZE)),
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
