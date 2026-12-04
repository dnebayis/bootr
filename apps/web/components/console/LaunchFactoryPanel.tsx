'use client';

import { useQuery } from '@tanstack/react-query';
import { usePublicClient } from 'wagmi';
import type { Address } from 'viem';
import { LAUNCH_PAIRS_SOURCE_FACTORY } from '@bootr/shared/launch-pairs';
import { launchFactoryAdminAbi } from '@/lib/abi/launchAdmin';
import { appChain } from '@/lib/chains';
import { mirrorStatus, readStartTickGaps, START_TICK_CAP_TICKS, type StartTickHealth } from '@/lib/coins/admin';
import { mockCoinAdmin } from '@/lib/coins/mock';
import { env } from '@/lib/env';
import { useNow } from '@/lib/hooks';
import { cn } from '@/components/ui/cn';
import { Button } from '@/components/ui/Button';
import { KV, Panel } from '@/components/ui/Panel';
import { Skeleton } from '@/components/ui/Skeleton';
import { AddressLink, useCoinLauncherAdmin, useLaunchFactoryAdmin, useOwnerWrite } from './coin-admin';
import { OwnerNote } from './owner';

const pct = (n: number) => `${n.toLocaleString('en-US', { maximumFractionDigits: 4 })}%`;

/**
 * "Launch factory": Bootr's launch factory, read from the coin launcher (`factory()`). Its roles, whether it takes
 * launches, its tax policy (read-only), and Accept ownership for the connected pending owner, the one write sent to it
 * from the site. Below, the start-tick mirror: its last run from the supervisor's `/health` (`/api/admin/start-ticks`)
 * and the pairs whose start tick is further than the cap from the source factory's, read from both factories.
 */
export function LaunchFactoryPanel({ launcher }: { launcher: Address }) {
  const l = useCoinLauncherAdmin(launcher).data;
  const read = useLaunchFactoryAdmin(l?.factory);
  const f = read.data;
  const { send, pending, me } = useOwnerWrite();
  const canAccept = !!f?.pendingOwner && (env.useMock || (!!me && me.toLowerCase() === f.pendingOwner.toLowerCase()));

  return (
    <Panel title="Launch factory" action={<OwnerNote owner={f?.owner} label="Launch factory" />}>
      <div className="flex flex-col gap-6" data-testid="launch-factory-panel">
        {!l || read.isPending ? (
          <Skeleton className="h-40" />
        ) : !f ? (
          <p className="text-sm text-danger">The launch factory at {l.factory} could not be read.</p>
        ) : (
          <>
            <div className="grid gap-6 sm:grid-cols-2">
              <dl>
                <KV label="Factory">
                  <AddressLink address={l.factory} />
                </KV>
                <KV label="Owner">
                  <AddressLink address={f.owner} testId="factory-owner" />
                </KV>
                <KV label="Pending owner">
                  <AddressLink address={f.pendingOwner} testId="factory-pending-owner" />
                </KV>
                <KV label="Price updater">
                  <AddressLink address={f.priceUpdater} />
                </KV>
                <KV label="Launches">
                  <span data-testid="factory-launches">{f.launchesEnabled ? 'Enabled' : 'Disabled'}</span>
                </KV>
                <KV label="Protocol fee recipient">
                  <AddressLink address={f.policy.protocolRecipient} testId="factory-protocol-recipient" />
                </KV>
              </dl>
              <dl data-testid="factory-tax-policy">
                <KV label="Buy tax">
                  {pct(f.policy.minBuyTaxBps / 10_000)} to {pct(f.policy.maxBuyTaxBps / 10_000)}
                </KV>
                <KV label="Sell tax">
                  {pct(f.policy.minSellTaxBps / 10_000)} to {pct(f.policy.maxSellTaxBps / 10_000)}
                </KV>
                <KV label="Protocol share of the tax">{pct(f.policy.protocolTaxShare * 100)}</KV>
                <KV label="Protocol fee per trade">
                  {pct(f.policy.minProtocolPct)} to {pct(f.policy.maxProtocolPct)}
                </KV>
                <KV label="Sniper tax">
                  {pct(f.policy.antiSnipeStartPct)}, falling over {f.policy.antiSnipeSeconds} s
                </KV>
                <KV label="Least holding for dividends">{f.policy.minDividendHolding.toLocaleString('en-US')} coins</KV>
                <KV label="Tick spacing">{f.tickSpacing}</KV>
              </dl>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-4">
              <p className="max-w-xl text-caption text-mute">
                The tax policy is read-only here. The only write sent to the factory from the site is <span className="font-mono">acceptOwnership</span>, by the pending owner.
              </p>
              {f.pendingOwner ? (
                <Button
                  variant="ink"
                  disabled={!canAccept}
                  title={canAccept ? undefined : 'Connect the pending owner’s wallet to accept'}
                  loading={pending === 'Accept ownership'}
                  onClick={() => void send('Accept ownership', { address: l.factory, abi: launchFactoryAdminAbi, functionName: 'acceptOwnership' }, () => mockCoinAdmin.acceptFactoryOwnership())}
                >
                  Accept ownership
                </Button>
              ) : null}
            </div>
            <StartTickMirror factory={l.factory} />
          </>
        )}
      </div>
    </Panel>
  );
}

async function fetchMirror(): Promise<{ reachable: boolean; startTicks: StartTickHealth | null }> {
  if (env.useMock) return { reachable: true, startTicks: mockCoinAdmin.startTicks() };
  const res = await fetch('/api/admin/start-ticks', { cache: 'no-store' });
  if (!res.ok) throw new Error(`start-ticks answered ${res.status}`);
  return (await res.json()) as { reachable: boolean; startTicks: StartTickHealth | null };
}

function StartTickMirror({ factory }: { factory: Address }) {
  const now = useNow();
  const client = usePublicClient({ chainId: appChain.id });
  const health = useQuery({ queryKey: ['console', 'start-ticks'], queryFn: fetchMirror, staleTime: 60_000, retry: 1 });
  const gaps = useQuery({
    queryKey: ['console', 'start-tick-gaps', factory.toLowerCase()],
    queryFn: () => (env.useMock ? mockCoinAdmin.startTickGaps() : readStartTickGaps(client!, factory)),
    enabled: env.useMock || !!client,
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const status = health.data ? mirrorStatus(health.data.startTicks, now, health.data.reachable) : null;

  return (
    <div className="flex flex-col gap-3 border-t border-hairline pt-4" data-testid="start-tick-mirror">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-caption font-medium text-ink">Start-tick mirror</div>
        <span className="text-caption text-mute">
          Source factory <AddressLink address={LAUNCH_PAIRS_SOURCE_FACTORY} />
        </span>
      </div>
      {health.isPending ? (
        <Skeleton className="h-24" />
      ) : !status ? (
        <p className="text-caption text-danger">The mirror&rsquo;s last run could not be read.</p>
      ) : (
        <>
          <p className={cn('text-sm', status.tone === 'warn' ? 'text-danger' : 'text-ink')} data-testid="start-tick-headline">
            {status.headline}
          </p>
          {status.facts.length ? (
            <dl className="grid gap-x-6 sm:grid-cols-2" data-testid="start-tick-facts">
              {status.facts.map((x) => (
                <KV key={x.label} label={x.label}>
                  {x.value}
                </KV>
              ))}
            </dl>
          ) : null}
        </>
      )}
      <div className="flex flex-wrap items-baseline justify-between gap-2 pt-2">
        <div className="text-caption font-medium text-ink">Pairs over the cap</div>
        <Button size="sm" variant="ghost" onClick={() => void gaps.refetch()} loading={gaps.isFetching} loadingLabel="Comparing…">
          Compare again
        </Button>
      </div>
      <p className="text-caption text-mute">
        Registered on both factories, with start ticks more than {START_TICK_CAP_TICKS.toLocaleString('en-US')} ticks (about 35%) apart. The mirror never moves these; only the owner can, outside the site.
      </p>
      {gaps.isPending ? (
        <Skeleton className="h-16" />
      ) : !gaps.data ? (
        <p className="text-caption text-danger">The two factories could not be compared.</p>
      ) : (
        <>
          <p className="text-caption text-mute" data-testid="start-tick-compared">
            {gaps.data.compared} pairs compared, {gaps.data.differing} differ{gaps.data.unread ? `, ${gaps.data.unread} could not be read` : ''}.
          </p>
          {gaps.data.gaps.length === 0 ? (
            <p className="text-sm text-ink">None.</p>
          ) : (
            <table className="w-full border-collapse text-sm" data-testid="start-tick-gaps">
              <thead>
                <tr className="text-left text-caption text-mute">
                  <th className="py-1 font-normal">Pair</th>
                  <th className="py-1 text-right font-normal">Ours</th>
                  <th className="py-1 text-right font-normal">Source</th>
                  <th className="py-1 text-right font-normal">Apart</th>
                </tr>
              </thead>
              <tbody className="font-mono tabular">
                {gaps.data.gaps.map((g) => (
                  <tr key={g.pair.address} className="border-t border-hairline">
                    <td className="py-1.5 font-sans text-ink">{g.pair.symbol}</td>
                    <td className="py-1.5 text-right">{g.ours}</td>
                    <td className="py-1.5 text-right">{g.source}</td>
                    <td className="py-1.5 text-right text-danger">{g.move.toLocaleString('en-US')} ticks</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  );
}
