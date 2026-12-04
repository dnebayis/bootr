'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useReadContract } from 'wagmi';
import type { Address } from 'viem';
import { coinLauncherAbi } from '@/lib/abi/coinLauncher.abi';
import { appChain } from '@/lib/chains';
import { claimAssetsOf, sharesOf } from '@/lib/coins/claims';
import { coinKeys } from '@/lib/coins/indexer';
import type { CoinDetail } from '@/lib/coins/types';
import { useEscrowWithdraw } from '@/lib/coins/use-withdraw';
import { env } from '@/lib/env';
import { shortAddr, units } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Panel } from '@/components/ui/Panel';

/**
 * "Your share": what the connected wallet can withdraw because it receives part of this coin's tax (the creator's row
 * or an extra recipient row). The amounts are the fee escrow's own balances, read from the chain; Withdraw sends
 * `claimFor(wallet, asset)` on the escrow the coin's launcher names (`feeEscrow()`), which pays this wallet. Nothing
 * shows for a wallet that receives no share. Mock mode stands in for the coin's creator.
 */
export function CoinWithdraw({ detail, wallet }: { detail: CoinDetail; wallet: Address | undefined }) {
  const { coin, feeSlots } = detail;
  const viewer = env.useMock ? coin.creator : wallet;
  const shares = sharesOf(viewer, feeSlots);
  const queryClient = useQueryClient();
  const escrowRead = useReadContract({ address: coin.launcher, abi: coinLauncherAbi, functionName: 'feeEscrow', chainId: appChain.id, query: { enabled: !env.useMock && shares.length > 0 } });
  const escrow = env.useMock ? coin.feeEscrow : escrowRead.data;
  const fees = useEscrowWithdraw({
    escrow,
    recipient: viewer,
    assets: claimAssetsOf(coin),
    enabled: shares.length > 0,
    onDone: () => void queryClient.invalidateQueries({ queryKey: coinKeys.coin(coin.id) }),
  });
  if (shares.length === 0 || !viewer) return null;

  const pct = shares.reduce((n, s) => n + s.bps, 0) / 100;
  const pctLabel = pct.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const reading = fees.reading || (!env.useMock && escrowRead.isPending);

  return (
    <Panel title="Your share" action={<span className="font-mono text-caption text-mute" title={viewer}>{shortAddr(viewer, 6, 4)}</span>}>
      <div className="flex flex-col gap-3" data-testid="coin-withdraw">
        <p className="text-caption text-body">
          Your wallet receives {pctLabel}% of this coin&rsquo;s tax. It adds up here until you withdraw it to your wallet.
        </p>
        <ul className="flex flex-col divide-y divide-hairline border-y border-hairline">
          {fees.rows.map((row) => {
            const label = fees.labelOf(row);
            return (
              <li key={row.currency} className="flex items-center justify-between gap-3 py-2.5" data-testid={`withdraw-${row.side}`}>
                <div className="min-w-0">
                  <div className="text-caption text-mute">{row.symbol} ready to withdraw</div>
                  <div className="font-mono text-base text-ink tabular" data-testid={`withdraw-${row.side}-amount`}>
                    {reading ? '…' : row.amount == null ? '—' : `${units(row.amount, row.decimals, 6)} ${row.symbol}`}
                  </div>
                </div>
                <Button size="sm" variant="secondary" onClick={() => void fees.withdraw(row)} disabled={!row.amount || !fees.canSend || !!fees.pending} loading={fees.pending === label}>
                  {label}
                </Button>
              </li>
            );
          })}
        </ul>
        {fees.failed && !reading ? <p className="text-caption text-danger">Your balance could not be read. Try again in a moment.</p> : null}
        <p className="text-caption text-mute">One balance per asset holds your share from every coin that pays you, so it can include other coins.</p>
      </div>
    </Panel>
  );
}
