import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { OwnWalletRoute } from '@/components/coins/WalletPrivacyView';
import { ClientOnly } from '@/components/ui/ClientOnly';
import { Skeleton } from '@/components/ui/Skeleton';
import { plainCoinsOn } from '@/lib/coins/feature';

export const metadata: Metadata = { title: 'Private balances', description: 'The coins with privacy your wallet has used, and what the chain shows of it.' };

/** The connected wallet's private balances. Like the coin page, it exists only where coins without an agent are switched on. */
export default function WalletPage() {
  if (!plainCoinsOn) notFound();
  return (
    <ClientOnly fallback={<Skeleton className="h-96 rounded-md" />}>
      <OwnWalletRoute />
    </ClientOnly>
  );
}
