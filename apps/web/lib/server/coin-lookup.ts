import { coinLaunchContext } from '@/lib/coins/launch';
import type { ContractUriCoin } from '@/lib/coins/metadata';
import { env } from '@/lib/env';

/**
 * The indexed coin without an agent launched under `launchId`, or null when the indexer has none. Its `context` is the
 * exact string the launch form writes (`coinLaunchContext`), so the lookup is one equality filter on the indexer's
 * `coin` table; if two launches ever carried the same context, the earliest one owns the id. Mock mode has no server
 * copy of these coins and answers null. Throws when the indexer is unreachable.
 */
export async function findCoinByLaunchId(launchId: string): Promise<ContractUriCoin | null> {
  if (env.useMock) return null;
  const res = await fetch(`${env.indexerUrl}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query: 'query CoinByContext($where: coinFilter) { coins(where: $where, orderBy: "launchedAt", orderDirection: "asc", limit: 1) { items { id name symbol image metadata } } }',
      variables: { where: { context: coinLaunchContext(launchId) } },
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Indexer responded ${res.status}`);
  const body = (await res.json()) as { data?: { coins: { items: ContractUriCoin[] } }; errors?: { message: string }[] };
  if (body.errors?.length || !body.data) throw new Error(body.errors?.map((e) => e.message).join('; ') || 'Empty indexer response');
  return body.data.coins.items[0] ?? null;
}
