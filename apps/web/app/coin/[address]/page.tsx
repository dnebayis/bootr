import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CoinRoute, CoinSkeleton } from '@/components/coins/CoinView';
import { ClientOnly } from '@/components/ui/ClientOnly';
import { plainCoinsOn } from '@/lib/coins/feature';

export const metadata: Metadata = { title: 'Coin' };

/**
 * The page of a coin without an agent. It exists only where those coins are switched on (`lib/coins/feature.ts`);
 * everywhere else the route answers "not found". Like the token page, it never reads `params` on the server: the route
 * is one static shell and the address is read on the client after hydration.
 */
export default function CoinPage() {
  if (!plainCoinsOn) notFound();
  return (
    <ClientOnly fallback={<CoinSkeleton />}>
      <CoinRoute />
    </ClientOnly>
  );
}
