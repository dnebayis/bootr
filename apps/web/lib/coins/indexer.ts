'use client';

/**
 * The indexer's read side for coins without an agent: `GET /coins/list` and `GET /coin/:id`
 * (apps/indexer/src/api/coin-routes.ts). These coins are in no agent list and no agent query; in mock mode the reads
 * resolve from `lib/coins/mock.ts`.
 */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { env } from '../env';
import { mockCoins } from './mock';
import type { CoinDetail, CoinListFilters, CoinPage } from './types';
import { coinListQuery } from './view';

export const COIN_PAGE_SIZE = 48;

const delay = (ms = 220) => new Promise((r) => setTimeout(r, ms));

export async function fetchCoins(filters: CoinListFilters, after: string | null = null, limit = COIN_PAGE_SIZE): Promise<CoinPage> {
  if (env.useMock) {
    await delay();
    return mockCoins.list(filters, after, limit);
  }
  const res = await fetch(`${env.indexerUrl}/coins/list?${coinListQuery(filters, after, limit)}`);
  if (!res.ok) throw new Error(`Indexer responded ${res.status} for /coins/list`);
  return (await res.json()) as CoinPage;
}

/** A coin's page, or null for an address that is not a coin of this path (the indexer answers 404). */
export async function fetchCoin(id: string): Promise<CoinDetail | null> {
  if (env.useMock) {
    await delay();
    return mockCoins.detail(id);
  }
  const res = await fetch(`${env.indexerUrl}/coin/${id.toLowerCase()}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Indexer responded ${res.status} for /coin/${id}`);
  return (await res.json()) as CoinDetail;
}

/**
 * Query keys. A coin's page sits under `['token', id]`, the key the trade panel refreshes after a swap, so a buy or a
 * sell shows up without a second mechanism.
 */
export const coinKeys = {
  feed: (filters: CoinListFilters) => ['coins', 'feed', filters] as const,
  coin: (id: string) => ['token', id.toLowerCase(), 'coin'] as const,
};

export function useCoinFeed(filters: CoinListFilters, enabled = true) {
  return useInfiniteQuery({
    queryKey: coinKeys.feed(filters),
    queryFn: ({ pageParam }) => fetchCoins(filters, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.pageInfo.hasNextPage ? last.pageInfo.endCursor : undefined),
    enabled,
    // The indexer's stream carries no hints for these coins, so the list asks again by itself.
    refetchInterval: 30_000,
  });
}

export function useCoin(id: string | undefined) {
  return useQuery({ queryKey: coinKeys.coin(id ?? ''), queryFn: () => fetchCoin(id!), enabled: !!id, refetchInterval: 20_000 });
}
