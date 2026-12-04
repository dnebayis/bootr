'use client';

/**
 * What the console's three panels of coins without an agent share: the launcher's and the factory's state (one query
 * each, shared by key), the owner's writes (simulated from the connected wallet, then sent, with the revert in words),
 * and a short address link. Mock mode reads and changes `mockCoinAdmin` instead of the chain.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useConnection, usePublicClient, useWriteContract } from 'wagmi';
import { toast } from 'sonner';
import type { Abi, Address } from 'viem';
import { appChain, explorer } from '@/lib/chains';
import { ownerWriteProblem, readCoinLauncherAdmin, readLaunchFactoryAdmin } from '@/lib/coins/admin';
import { mockCoinAdmin } from '@/lib/coins/mock';
import { env } from '@/lib/env';
import { shortAddr } from '@/lib/format';
import { useTxRunner } from '@/lib/tx';

export const coinAdminKeys = {
  launcher: (launcher: Address) => ['console', 'coin-launcher', launcher.toLowerCase()] as const,
  blocked: (launcher: Address) => ['console', 'coin-launcher', launcher.toLowerCase(), 'blocked'] as const,
  factory: (factory: Address | undefined) => ['console', 'launch-factory', factory?.toLowerCase() ?? ''] as const,
};

export function useCoinLauncherAdmin(launcher: Address) {
  const client = usePublicClient({ chainId: appChain.id });
  return useQuery({
    queryKey: coinAdminKeys.launcher(launcher),
    queryFn: () => (env.useMock ? mockCoinAdmin.launcher() : readCoinLauncherAdmin(client!, launcher)),
    enabled: env.useMock || !!client,
    staleTime: 30_000,
    retry: 1,
  });
}

export function useLaunchFactoryAdmin(factory: Address | undefined) {
  const client = usePublicClient({ chainId: appChain.id });
  return useQuery({
    queryKey: coinAdminKeys.factory(factory),
    queryFn: () => (env.useMock ? mockCoinAdmin.factory() : readLaunchFactoryAdmin(client!, factory!)),
    enabled: !!factory && (env.useMock || !!client),
    staleTime: 30_000,
    retry: 1,
  });
}

type Call = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] };

/**
 * An owner's write: simulated from the connected wallet (a revert is put in words and the wallet is never asked), then
 * sent and confirmed with the console's toasts. Mock mode applies `mock` and says so. Resolves true once confirmed.
 */
export function useOwnerWrite() {
  const { address: me } = useConnection();
  const client = usePublicClient({ chainId: appChain.id });
  const write = useWriteContract();
  const { run, pending } = useTxRunner();
  const queryClient = useQueryClient();

  const send = async (label: string, call: Call, mock: () => void): Promise<boolean> => {
    if (env.useMock) {
      mock();
      toast.success(`Mock: ${label} sent`);
      void queryClient.invalidateQueries({ queryKey: ['console'] });
      return true;
    }
    if (!me || !client) {
      toast.error('Connect the owner’s wallet first.');
      return false;
    }
    const r = await run(
      label,
      async () => {
        await client.simulateContract({ ...call, account: me } as never);
        return write.mutateAsync({ ...call, chainId: appChain.id } as never);
      },
      { describeError: ownerWriteProblem },
    );
    if (r) void queryClient.invalidateQueries({ queryKey: ['console'] });
    return !!r;
  };

  return { send, pending, me };
}

/** An address as a short explorer link, or "None" for none. */
export function AddressLink({ address, testId }: { address: Address | null | undefined; testId?: string }) {
  if (!address) return <span className="text-mute" data-testid={testId}>None</span>;
  return (
    <a href={explorer.address(address)} target="_blank" rel="noopener noreferrer" className="font-mono hover:text-link" title={address} data-testid={testId}>
      {shortAddr(address, 6, 4)}
    </a>
  );
}
