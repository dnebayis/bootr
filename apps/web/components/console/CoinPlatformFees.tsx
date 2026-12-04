'use client';

import { useQuery } from '@tanstack/react-query';
import type { Address } from 'viem';
import { shareAssets, shareRecipients, shareTotals, type ShareRecipient } from '@/lib/coins/admin';
import type { ClaimAsset } from '@/lib/coins/claims';
import { fetchShareBalances } from '@/lib/coins/indexer';
import { useEscrowWithdraw } from '@/lib/coins/use-withdraw';
import { env } from '@/lib/env';
import { shortAddr, units, usd } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Empty, Panel } from '@/components/ui/Panel';
import { Skeleton } from '@/components/ui/Skeleton';
import { AddressLink, useCoinLauncherAdmin, useLaunchFactoryAdmin } from './coin-admin';

const ROLE_WORDS = { platform: 'platform share', protocol: 'protocol share' } as const;

/**
 * "Platform fees from coins without an agent": what the fee escrow of Bootr's launch factory holds for the launcher's
 * platform recipient and the factory's protocol fee recipient (and any earlier one the indexer has credited), per
 * asset, read from the escrow (`owed`), each with a Withdraw that sends `claimFor(recipient, asset)`: any wallet may
 * send it and it always pays the recipient. Below, the indexer's dollar totals of both shares.
 */
export function CoinPlatformFeesPanel({ launcher }: { launcher: Address }) {
  const l = useCoinLauncherAdmin(launcher).data;
  const f = useLaunchFactoryAdmin(l?.factory).data;
  const rows = useQuery({ queryKey: ['console', 'coin-share-balances'], queryFn: fetchShareBalances, staleTime: 60_000, retry: 1 });
  const recipients = shareRecipients(l?.defaults.platformRecipient ?? null, f?.policy.protocolRecipient ?? null, rows.data ?? []);
  const assets = shareAssets(rows.data ?? []);
  const totals = rows.data ? shareTotals(rows.data) : null;

  return (
    <Panel title="Platform fees from coins without an agent" bodyClassName="p-0">
      <div data-testid="coin-platform-fees">
        <p className="border-b border-hairline px-4 py-2 text-caption text-mute">
          Every trade of these coins credits the platform&rsquo;s share (to the coin launcher&rsquo;s platform recipient) and the protocol&rsquo;s share (to the launch
          factory&rsquo;s protocol fee recipient) in the factory&rsquo;s fee escrow, one balance per recipient and asset across all coins.{' '}
          <span className="font-mono text-ink">claimFor(recipient, asset)</span> pays a whole balance; any wallet may send it and it always pays the recipient. A coin
          keeps the recipients it launched with, so an earlier recipient the indexer has seen is listed too.
        </p>
        {!l || (!f && !rows.data) ? (
          <div className="p-4">
            <Skeleton className="h-32" />
          </div>
        ) : recipients.length === 0 ? (
          <Empty>No recipient to show.</Empty>
        ) : (
          <div className="divide-y divide-hairline border-b border-hairline">
            {recipients.map((r) => (
              <RecipientBalances key={r.address} escrow={l.feeEscrow} recipient={r} assets={assets} />
            ))}
          </div>
        )}
        <div className="grid grid-cols-2 gap-px bg-hairline sm:grid-cols-4" data-testid="coin-share-totals">
          {[
            ['Credited, platform share', totals ? usd(totals.platformCreditedUsd, { compact: false }) : '—'],
            ['Credited, protocol share', totals ? usd(totals.protocolCreditedUsd, { compact: false }) : '—'],
            ['Claimed, both shares', totals ? usd(totals.platformClaimedUsd + totals.protocolClaimedUsd, { compact: false }) : '—'],
            ['Coins', totals ? String(totals.coins) : '—'],
          ].map(([k, v]) => (
            <div key={k} className="bg-canvas px-4 py-3">
              <div className="text-caption text-mute">{k}</div>
              <div className="font-mono text-base text-ink tabular">{v}</div>
            </div>
          ))}
        </div>
        <p className="px-4 py-2 text-caption text-mute">
          {rows.isError ? 'The indexer did not answer, so the totals are unknown.' : 'Totals from the indexer, in dollars at the time of each trade: only coins paired with ETH or USDC carry dollars.'}
        </p>
      </div>
    </Panel>
  );
}

function RecipientBalances({ escrow, recipient, assets }: { escrow: Address; recipient: ShareRecipient; assets: ClaimAsset[] }) {
  const short = shortAddr(recipient.address, 6, 4);
  const fees = useEscrowWithdraw({ escrow, recipient: recipient.address, assets, label: (a) => `Withdraw ${a.symbol} to ${short}` });
  return (
    <div className="px-4 py-3" data-testid="coin-share-recipient">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-sm text-ink">
          <AddressLink address={recipient.address} /> <span className="text-caption text-mute">{recipient.roles.map((r) => ROLE_WORDS[r]).join(', ')}{recipient.current ? '' : ', earlier recipient'}</span>
        </span>
        {fees.failed ? <span className="text-caption text-danger">The escrow could not be read.</span> : null}
      </div>
      <ul className="flex flex-col">
        {fees.rows.map((row) => {
          const label = fees.labelOf(row);
          return (
            <li key={row.currency} className="flex items-center justify-between gap-3 py-1.5" data-testid={`coin-share-${row.symbol.toLowerCase()}`}>
              <span className="font-mono text-sm text-ink tabular">{fees.reading ? '…' : row.amount == null ? '—' : `${units(row.amount, row.decimals, 6)} ${row.symbol}`}</span>
              <Button size="sm" variant="secondary" onClick={() => void fees.withdraw(row)} disabled={!row.amount || !fees.canSend || !!fees.pending} loading={fees.pending === label} title={!env.useMock && !fees.canSend ? 'Connect any wallet to send the withdrawal' : undefined}>
                Withdraw {row.symbol}
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
