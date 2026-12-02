import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AddressWalletRoute } from '@/components/coins/WalletPrivacyView';
import { ClientOnly } from '@/components/ui/ClientOnly';
import { Skeleton } from '@/components/ui/Skeleton';
import { plainCoinsOn } from '@/lib/coins/feature';

export const metadata: Metadata = { title: 'Private balances', description: 'What the chain shows of an address’s private balances.' };

/**
 * Any address's public record with coins with privacy, read-only (the connected owner on their own address can also
 * show the private balances). The address is read on the client, so the route stays one static shell.
 */
export default function AddressWalletPage() {
  if (!plainCoinsOn) notFound();
  return (
    <ClientOnly fallback={<Skeleton className="h-96 rounded-md" />}>
      <AddressWalletRoute />
    </ClientOnly>
  );
}
