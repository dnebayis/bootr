'use client';

import { useConnection, useReadContract } from 'wagmi';
import type { Address } from 'viem';
import type { coinLauncherAbi } from '@/lib/abi/coinLauncher.abi';
import type { guardianAbi } from '@/lib/abi/guardian';
import type { launchFactoryAdminAbi } from '@/lib/abi/launchAdmin';
import type { launcherAbi } from '@/lib/abi/launcher';
import { appChain } from '@/lib/chains';
import { env } from '@/lib/env';
import { shortAddr } from '@/lib/format';
import { cn } from '@/components/ui/cn';

/** A console contract's `owner()` (never read in mock mode). */
export function useOwner(address: Address | undefined, abi: typeof launcherAbi | typeof guardianAbi | typeof coinLauncherAbi | typeof launchFactoryAdminAbi) {
  return useReadContract({ address, abi, functionName: 'owner', chainId: appChain.id, query: { enabled: !!address && !env.useMock } });
}

/** A panel's owner mark: OWNER CONNECTED, or the owner's address in red when the connected wallet is not it. */
export function OwnerNote({ owner, label }: { owner: Address | undefined; label: string }) {
  const { address } = useConnection();
  if (env.useMock) return <span className="font-mono text-micro text-mute">MOCK</span>;
  if (!owner) return null;
  const me = address?.toLowerCase() === owner.toLowerCase();
  return (
    <span className={cn('font-mono text-micro', me ? 'text-mute' : 'text-danger')} title={`${label} owner ${owner}`}>
      {me ? 'OWNER CONNECTED' : `OWNER ${shortAddr(owner, 6, 4)}`}
    </span>
  );
}
