'use client';

/**
 * One recipient's balances in the fee escrow of Bootr's launch factory, read from the escrow itself
 * (`owed(recipient, currency)` per asset), and the withdrawal of one of them (`claimFor(recipient, currency)`, which pays
 * the recipient whoever sends it). The call is simulated from the connected wallet before the wallet is asked, its
 * revert is put in words (`withdrawProblem`), and the balances are read again once it is confirmed. Mock mode reads
 * and empties `mockCoins`' ledger instead. Used by the coin page (a creator's share) and the admin console (the
 * platform's and the protocol's).
 */
import { useState } from 'react';
import { useConnection, usePublicClient, useReadContracts, useWriteContract } from 'wagmi';
import { toast } from 'sonner';
import type { Address } from 'viem';
import { launchFeeEscrowAbi } from '../abi/launchAdmin';
import { builderDataSuffix } from '../attribution';
import { appChain } from '../chains';
import { env } from '../env';
import { useTxRunner } from '../tx';
import { withdrawableOf, withdrawProblem, type ClaimAsset, type Withdrawable } from './claims';
import { mockCoins } from './mock';

export function useEscrowWithdraw({
  escrow,
  recipient,
  assets,
  enabled = true,
  onDone,
  label = (a) => `Withdraw ${a.symbol}`,
}: {
  escrow: Address | undefined;
  recipient: Address | undefined;
  assets: readonly ClaimAsset[];
  enabled?: boolean;
  onDone?: () => void;
  /** The toast's name of a withdrawal; unique per recipient where several share a page. */
  label?: (a: Pick<ClaimAsset, 'symbol'>) => string;
}) {
  const live = !env.useMock && !!escrow && !!recipient && enabled;
  const { address: me } = useConnection();
  const client = usePublicClient({ chainId: appChain.id });
  const write = useWriteContract();
  const { run, pending } = useTxRunner();
  // Mock mode re-renders from its own ledger after a withdrawal.
  const [, setMockTick] = useState(0);

  const reads = useReadContracts({
    allowFailure: true,
    contracts: assets.map((a) => ({ address: escrow, abi: launchFeeEscrowAbi, functionName: 'owed' as const, args: [recipient!, a.currency] as const, chainId: appChain.id })),
    query: { enabled: live && assets.length > 0 },
  });

  const amounts = assets.map((a, i): bigint | null => {
    if (!enabled || !recipient) return null;
    if (env.useMock) return mockCoins.owed(recipient, a.currency);
    const r = reads.data?.[i];
    return r?.status === 'success' ? (r.result as bigint) : null;
  });
  const rows: Withdrawable[] = withdrawableOf(assets, amounts);
  const labelOf = label;

  const withdraw = async (a: ClaimAsset): Promise<boolean> => {
    const name = labelOf(a);
    if (env.useMock) {
      if (!recipient) return false;
      mockCoins.claim(recipient, a.currency);
      toast.success(`Mock: ${name} sent`);
      setMockTick((n) => n + 1);
      onDone?.();
      return true;
    }
    if (!escrow || !recipient || !me || !client) return false;
    const r = await run(
      name,
      async () => {
        // Simulated from the connected wallet first: a revert is shown in words and the wallet is never asked.
        await client.simulateContract({ address: escrow, abi: launchFeeEscrowAbi, functionName: 'claimFor', args: [recipient, a.currency], account: me });
        return write.mutateAsync({ address: escrow, abi: launchFeeEscrowAbi, functionName: 'claimFor', args: [recipient, a.currency], chainId: appChain.id, dataSuffix: builderDataSuffix });
      },
      { describeError: (e) => withdrawProblem(e, a.symbol) },
    );
    if (r) {
      void reads.refetch();
      onDone?.();
    }
    return !!r;
  };

  return {
    rows,
    /** True while the escrow is being read for the first time. */
    reading: live && reads.isPending,
    /** True when every read failed. */
    failed: live && !reads.isPending && rows.every((r) => r.amount == null),
    withdraw,
    /** The label of the withdrawal in flight (the toast's), or null. */
    pending,
    labelOf,
    /** Whether a withdrawal can be sent from here: a connected wallet (any wallet: the escrow always pays the recipient). */
    canSend: env.useMock || !!me,
    refetch: () => void reads.refetch(),
  };
}
