'use client';

/**
 * The wallet page's read: the indexer's `GET /wallet/:address/privacy` (public data only), or mock mode's own record.
 */
import { useQuery } from '@tanstack/react-query';
import type { Address } from 'viem';
import { env } from '../../env';
import { mockPrivate } from './mock';
import type { WalletPrivacy } from './wallet';

export const WALLET_HISTORY_LIMIT = 50;

export async function fetchWalletPrivacy(address: Address, limit = WALLET_HISTORY_LIMIT): Promise<WalletPrivacy> {
  if (env.useMock) {
    await new Promise((r) => setTimeout(r, 200));
    return mockPrivate.wallet(address);
  }
  const res = await fetch(`${env.indexerUrl}/wallet/${address.toLowerCase()}/privacy?limit=${limit}`);
  if (!res.ok) throw new Error(`Indexer responded ${res.status} for /wallet/${address}/privacy`);
  return (await res.json()) as WalletPrivacy;
}

export function useWalletPrivacy(address: Address | undefined) {
  return useQuery({ queryKey: ['private', 'wallet', address?.toLowerCase() ?? ''], queryFn: () => fetchWalletPrivacy(address!), enabled: !!address, refetchInterval: 30_000 });
}
