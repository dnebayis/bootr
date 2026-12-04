'use client';

/**
 * The indexer's read side for coins without an agent: `GET /coins/list` and `GET /coin/:id`
 * (apps/indexer/src/api/coin-routes.ts). These coins are in no agent list and no agent query; in mock mode the reads
 * resolve from `lib/coins/mock.ts`.
 */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { env } from '../env';
import { SHARE_KINDS, type CoinFeeBalanceRow } from './admin';
import { mockCoinAdmin, mockCoins } from './mock';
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

/** Pages of 1000 rows asked at most: far above the coins there are, and a bound on a runaway read. */
const SHARE_PAGES_MAX = 20;

/**
 * The indexer's `coinFeeBalance` rows of the platform's and the protocol's shares across every coin without an agent,
 * from its GraphQL (`coinFeeBalances`, filtered by kind, 1000 rows a page). For the admin console's totals and to find
 * recipients a coin launched with before the current ones.
 */
export async function fetchShareBalances(): Promise<CoinFeeBalanceRow[]> {
  if (env.useMock) {
    await delay();
    return mockCoinAdmin.feeBalances();
  }
  const query = /* GraphQL */ `
    query ShareBalances($kinds: [String!], $after: String) {
      coinFeeBalances(where: { kind_in: $kinds }, limit: 1000, after: $after) {
        items { recipient asset coin kind credited claimed outstanding creditedUsd claimedUsd }
        pageInfo { hasNextPage endCursor }
      }
    }
  `;
  const rows: CoinFeeBalanceRow[] = [];
  let after: string | null = null;
  for (let page = 0; page < SHARE_PAGES_MAX; page++) {
    const res = await fetch(`${env.indexerUrl}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { kinds: SHARE_KINDS, after } }) });
    if (!res.ok) throw new Error(`Indexer responded ${res.status} for coinFeeBalances`);
    const json = (await res.json()) as { data?: { coinFeeBalances: { items: CoinFeeBalanceRow[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }; errors?: { message: string }[] };
    if (json.errors?.length || !json.data) throw new Error(json.errors?.map((e) => e.message).join('; ') || 'Empty indexer response');
    const { items, pageInfo } = json.data.coinFeeBalances;
    rows.push(...items.map((r) => ({ ...r, creditedUsd: Number(r.creditedUsd), claimedUsd: Number(r.claimedUsd) })));
    if (!pageInfo.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }
  return rows;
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

/** How long a coin the indexer has not seen yet is asked for again every few seconds: a launch lands on its page before the indexer has taken its block. */
const COIN_WAIT_TRIES = 40;
const COIN_WAIT_MS = 3_000;
/** How long the coin page shows "setting up" before it says "not found" (the polling above lasts about as long). */
export const COIN_WAIT_SHOWN_MS = COIN_WAIT_TRIES * COIN_WAIT_MS;

export function useCoin(id: string | undefined) {
  return useQuery({
    queryKey: coinKeys.coin(id ?? ''),
    queryFn: () => fetchCoin(id!),
    enabled: !!id,
    // Not found yet: ask again every 3 s for about two minutes (a coin just launched), then at the usual pace.
    refetchInterval: (query) => (query.state.data === null && query.state.dataUpdateCount < COIN_WAIT_TRIES ? COIN_WAIT_MS : 20_000),
  });
}
