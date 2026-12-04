'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { usePublicClient } from 'wagmi';
import { formatEther, zeroAddress, type Address } from 'viem';
import { LAUNCH_PAIRS, type LaunchPair } from '@bootr/shared/launch-pairs';
import { coinLauncherAbi } from '@/lib/abi/coinLauncher.abi';
import { appChain } from '@/lib/chains';
import { checkCoinDefaults, checkLaunchFee, coinDefaultsDraft, coinDefaultsEqual, INCO_WRAPPER_FACTORY, privateLaunchesState, readBlockedPairs, type CoinDefaultsDraft, type CoinLauncherAdmin } from '@/lib/coins/admin';
import { mockCoinAdmin } from '@/lib/coins/mock';
import { pairMatches } from '@/lib/coins/pairs';
import { env } from '@/lib/env';
import { Button } from '@/components/ui/Button';
import { Input, Label } from '@/components/ui/Field';
import { KV, Panel } from '@/components/ui/Panel';
import { Skeleton } from '@/components/ui/Skeleton';
import { AddressLink, coinAdminKeys, useCoinLauncherAdmin, useOwnerWrite } from './coin-admin';
import { OwnerNote } from './owner';

const PAIR_MATCHES_SHOWN = 6;

/**
 * "Coin launcher": `BootrCoinLauncher`, the launcher of coins without an agent (`NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS`).
 * Its owner and pending owner, Pause / Resume, `setCoinDefaults` (platform share and recipient, tax bounds, creator
 * rows) under `minPlatformBps`, `setLaunchFee`, private launches off and on (`setWrapperFactory` to zero or to Inco's
 * wrapper factory) and `setQuoteBlocked` per pair of the list. Every write is the owner's, for future launches only.
 */
export function CoinLauncherPanel({ launcher }: { launcher: Address }) {
  const state = useCoinLauncherAdmin(launcher);
  const l = state.data;
  return (
    <Panel title="Coin launcher" action={<OwnerNote owner={l?.owner} label="Coin launcher" />}>
      <div className="flex flex-col gap-6" data-testid="coin-launcher-panel">
        {state.isPending ? (
          <Skeleton className="h-48" />
        ) : !l ? (
          <p className="text-sm text-danger">The coin launcher at {launcher} could not be read.</p>
        ) : (
          <>
            <Status launcher={launcher} l={l} />
            <DefaultsForm launcher={launcher} l={l} />
            <LaunchFee launcher={launcher} l={l} />
            <PrivateLaunches launcher={launcher} l={l} />
            <BlockedPairs launcher={launcher} />
          </>
        )}
      </div>
    </Panel>
  );
}

function Status({ launcher, l }: { launcher: Address; l: CoinLauncherAdmin }) {
  const { send, pending } = useOwnerWrite();
  const label = l.paused ? 'Resume launches' : 'Pause launches';
  return (
    <div className="grid gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
      <dl>
        <KV label="Owner">
          <AddressLink address={l.owner} />
        </KV>
        <KV label="Pending owner">
          <AddressLink address={l.pendingOwner} testId="coin-launcher-pending-owner" />
        </KV>
        <KV label="Launches">
          <span data-testid="coin-launcher-paused">{l.paused ? 'Paused' : 'Open'}</span>
        </KV>
      </dl>
      <Button
        size="sm"
        variant="secondary"
        loading={pending === label}
        onClick={() => void send(label, { address: launcher, abi: coinLauncherAbi, functionName: l.paused ? 'unpause' : 'pause' }, () => mockCoinAdmin.setPaused(!l.paused))}
      >
        {label}
      </Button>
    </div>
  );
}

function DefaultsForm({ launcher, l }: { launcher: Address; l: CoinLauncherAdmin }) {
  const { send, pending } = useOwnerWrite();
  const [edit, setEdit] = useState<CoinDefaultsDraft | null>(null);
  const draft = edit ?? coinDefaultsDraft(l.defaults);
  const set = (k: keyof CoinDefaultsDraft, v: string) => setEdit({ ...draft, [k]: v });
  const { errors, value } = checkCoinDefaults(draft, l);
  const changed = !!value && !coinDefaultsEqual(value, l.defaults);
  const share = Number(draft.platformShareBps);

  const submit = async () => {
    if (!value || !changed) return;
    const ok = await send('setCoinDefaults', { address: launcher, abi: coinLauncherAbi, functionName: 'setCoinDefaults', args: [value] }, () => mockCoinAdmin.setDefaults(value));
    if (ok) setEdit(null);
  };

  const field = (k: keyof CoinDefaultsDraft, label: string, suffix?: string, hint?: string) => (
    <div>
      <Label htmlFor={`cd-${k}`} hint={hint}>
        {label}
      </Label>
      <Input id={`cd-${k}`} mono suffix={suffix} value={draft[k]} onChange={(e) => set(k, e.target.value.trim())} />
    </div>
  );

  return (
    <div className="flex flex-col gap-3 border-t border-hairline pt-4" data-testid="coin-defaults">
      <div className="text-caption font-medium text-ink">Defaults for new coins</div>
      <div className="grid gap-3 sm:grid-cols-3">
        {field('platformShareBps', 'Platform share', 'bps', Number.isFinite(share) ? `${share / 100}% of the pool after the protocol fee` : undefined)}
        {field('minTaxPct', 'Min tax', '%')}
        {field('maxTaxPct', 'Max tax', '%')}
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_160px]">
        {field('platformRecipient', 'Platform recipient')}
        {field('maxRewardRows', 'Creator rows', `of ${l.maxRewardRows}`)}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ul className="text-caption text-mute" data-testid="coin-defaults-problems">
          {errors.length ? (
            errors.map((e) => <li key={e}>{e}</li>)
          ) : (
            <li>
              The floor under the platform share is {l.minPlatformBps} bps (<span className="font-mono">minPlatformBps</span>). Taxes apply to each side. Existing coins keep their split.
            </li>
          )}
        </ul>
        <Button variant="ink" onClick={() => void submit()} disabled={!changed} loading={pending === 'setCoinDefaults'}>
          Send setCoinDefaults
        </Button>
      </div>
    </div>
  );
}

function LaunchFee({ launcher, l }: { launcher: Address; l: CoinLauncherAdmin }) {
  const { send, pending } = useOwnerWrite();
  const [draft, setDraft] = useState<string | null>(null);
  const current = formatEther(l.launchFeeWei);
  const value = draft ?? current;
  const checked = checkLaunchFee(value, l.maxLaunchFeeWei);
  const changed = 'wei' in checked && checked.wei !== l.launchFeeWei;

  const submit = async () => {
    if (!('wei' in checked) || !changed) return;
    const wei = checked.wei;
    const ok = await send('setLaunchFee', { address: launcher, abi: coinLauncherAbi, functionName: 'setLaunchFee', args: [wei] }, () => mockCoinAdmin.setLaunchFee(wei));
    if (ok) setDraft(null);
  };

  return (
    <div className="grid gap-3 border-t border-hairline pt-4 sm:grid-cols-[1fr_auto] sm:items-end" data-testid="coin-launch-fee">
      <div>
        <Label htmlFor="coin-launch-fee" hint={`on-chain: ${current} ETH`}>
          Launch fee
        </Label>
        <Input id="coin-launch-fee" mono suffix="ETH" inputMode="decimal" value={value} onChange={(e) => setDraft(e.target.value.trim())} aria-invalid={'error' in checked} />
        <p className="mt-1 text-caption text-mute">
          {'error' in checked ? checked.error : `Paid with each launch, on top of the dev buy, to the platform recipient. 0 turns it off. At most ${formatEther(l.maxLaunchFeeWei)} ETH.`}
        </p>
      </div>
      <Button variant="ink" onClick={() => void submit()} disabled={!changed} loading={pending === 'setLaunchFee'}>
        Send setLaunchFee
      </Button>
    </div>
  );
}

function PrivateLaunches({ launcher, l }: { launcher: Address; l: CoinLauncherAdmin }) {
  const { send, pending } = useOwnerWrite();
  const state = privateLaunchesState(l.wrapperFactory);
  const label = state === 'off' ? 'Turn private launches on' : 'Turn private launches off';
  const target: Address = state === 'off' ? INCO_WRAPPER_FACTORY : zeroAddress;
  return (
    <div className="grid gap-3 border-t border-hairline pt-4 sm:grid-cols-[1fr_auto] sm:items-end" data-testid="coin-private-launches">
      <div>
        <div className="text-caption font-medium text-ink">Private launches</div>
        <p className="mt-1 text-sm text-body" data-testid="coin-private-state">
          {state === 'off' ? (
            'Off: the wrapper factory is the zero address.'
          ) : (
            <>
              On, through {state === 'inco' ? 'Inco’s wrapper factory' : 'a wrapper factory that is not Inco’s'} <AddressLink address={l.wrapperFactory} />.
            </>
          )}
        </p>
        <p className="mt-1 text-caption text-mute">
          While off, a launch with privacy is refused and no creator can switch privacy on. Coins that have it keep it. On sets{' '}
          <span className="font-mono">setWrapperFactory</span> to Inco&rsquo;s wrapper factory.
        </p>
      </div>
      <Button variant="secondary" loading={pending === label} onClick={() => void send(label, { address: launcher, abi: coinLauncherAbi, functionName: 'setWrapperFactory', args: [target] }, () => mockCoinAdmin.setWrapperFactory(BigInt(target) === 0n ? null : target))}>
        {label}
      </Button>
    </div>
  );
}

function BlockedPairs({ launcher }: { launcher: Address }) {
  const client = usePublicClient({ chainId: appChain.id });
  const { send, pending } = useOwnerWrite();
  const [q, setQ] = useState('');
  const read = useQuery({
    queryKey: coinAdminKeys.blocked(launcher),
    queryFn: () => (env.useMock ? { blocked: mockCoinAdmin.blocked(), unread: 0 } : readBlockedPairs(client!, launcher)),
    enabled: env.useMock || !!client,
    staleTime: 60_000,
    retry: 1,
  });
  const blocked = useMemo(() => new Set((read.data?.blocked ?? []).map((p) => p.address.toLowerCase())), [read.data]);
  const matches = q.trim() ? LAUNCH_PAIRS.filter((p) => pairMatches(p, q)).slice(0, PAIR_MATCHES_SHOWN) : [];

  const toggle = (p: LaunchPair) => {
    const block = !blocked.has(p.address.toLowerCase());
    const label = `${block ? 'Block' : 'Unblock'} ${p.symbol}`;
    void send(label, { address: launcher, abi: coinLauncherAbi, functionName: 'setQuoteBlocked', args: [p.address, block] }, () => mockCoinAdmin.setBlocked(p.address, block));
  };
  const row = (p: LaunchPair) => {
    const isBlocked = blocked.has(p.address.toLowerCase());
    const label = `${isBlocked ? 'Unblock' : 'Block'} ${p.symbol}`;
    return (
      <li key={p.address} className="flex items-center justify-between gap-3 py-1.5" data-testid="coin-pair-row">
        <span className="min-w-0 truncate text-sm text-ink">
          {p.symbol} <span className="text-caption text-mute">{p.name}</span>
        </span>
        <span className="flex items-center gap-2">
          {p.address === zeroAddress ? <span className="font-mono text-caption text-mute">native</span> : <AddressLink address={p.address} />}
          <Button size="sm" variant={isBlocked ? 'secondary' : 'ghost'} onClick={() => toggle(p)} loading={pending === label} disabled={read.isPending}>
            {label}
          </Button>
        </span>
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-3 border-t border-hairline pt-4" data-testid="coin-blocked-pairs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-caption font-medium text-ink">Blocked pairs</div>
        <span className="text-caption text-mute">
          {read.isPending ? 'Reading…' : read.data ? `${read.data.blocked.length} of ${LAUNCH_PAIRS.length} blocked${read.data.unread ? `, ${read.data.unread} could not be read` : ''}` : 'Could not be read'}
        </span>
      </div>
      {read.data && read.data.blocked.length > 0 ? <ul className="divide-y divide-hairline">{read.data.blocked.map(row)}</ul> : <p className="text-caption text-mute">No pair is blocked: every pair the factory has registered can be launched against.</p>}
      <div>
        <Label htmlFor="coin-pair-search">Block or unblock a pair</Label>
        <Input id="coin-pair-search" placeholder="Ticker, name or address" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {matches.length ? <ul className="divide-y divide-hairline" data-testid="coin-pair-matches">{matches.map(row)}</ul> : q.trim() ? <p className="text-caption text-mute">No pair of the list matches.</p> : null}
    </div>
  );
}
