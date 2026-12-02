'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo } from 'react';
import { useCoinFeed } from '@/lib/coins/indexer';
import { pairByAddress } from '@/lib/coins/pairs';
import { COIN_SORTS, type Coin, type CoinListFilters, type CoinSort } from '@/lib/coins/types';
import { coinMarketCap, coinTaxLabel, coinVolume } from '@/lib/coins/view';
import { age, num } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { CardTilt, TokenCardSkeleton } from '@/components/tokens/TokenCard';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Field';
import { Empty } from '@/components/ui/Panel';
import { TokenImage } from '@/components/ui/TokenImage';
import { cn } from '@/components/ui/cn';
import { PrivacyMark } from './CoinPrivacyPanel';
import { PairKindIcon } from './PairPicker';

/** The list's state as the address carries it: `/?tab=plain&privacy=1&sort=mcap`. */
export function parseCoinListFilters(params: { get(name: string): string | null }): CoinListFilters {
  const sort = params.get('sort');
  return {
    ...(COIN_SORTS.some((s) => s.id === sort) && sort !== 'bumped' ? { sort: sort as CoinSort } : {}),
    ...(params.get('privacy') === '1' ? { privacy: true } : {}),
  };
}

export function coinListHref(filters: CoinListFilters): string {
  const q = new URLSearchParams({ tab: 'plain' });
  if (filters.privacy) q.set('privacy', '1');
  if (filters.sort && filters.sort !== 'bumped') q.set('sort', filters.sort);
  return `/?${q}`;
}

function Datum({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-micro text-mute">{label}</div>
      <div className="truncate font-mono text-sm text-ink tabular">{value}</div>
    </div>
  );
}

/**
 * One coin without an agent, in the home grid's card: the same frame, size and hover as an agent coin's card, with the
 * pair where the agent's status is and a small mark on a coin with privacy. It tilts toward the pointer and rests still.
 */
export function CoinCard({ coin, now }: { coin: Coin; now: number }) {
  const cap = coinMarketCap(coin);
  const volume = coinVolume(coin);
  const pair = pairByAddress(coin.pairedToken);
  return (
    <CardTilt>
      <Link
        href={`/coin/${coin.id}`}
        data-testid="coin-card"
        data-privacy={coin.privacy ? 'true' : 'false'}
        className="group flex h-[164px] flex-col gap-3 rounded-md border border-edge bg-canvas p-4 transition-colors duration-150 ease-base hover:border-accent"
      >
        <div className="flex items-start gap-3">
          <TokenImage src={coin.image} symbol={coin.symbol} size={48} className="rounded-xs" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium text-ink">{coin.name}</span>
              {coin.privacy ? <PrivacyMark className="shrink-0" /> : null}
            </div>
            <div className="mt-0.5 flex items-center gap-2 font-mono text-caption text-mute">
              <span>${coin.symbol}</span>
              <span aria-hidden="true">·</span>
              <span title={new Date(coin.launchedAt * 1000).toISOString()}>{age(coin.launchedAt, now)}</span>
            </div>
          </div>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <Datum label={cap.label} value={cap.value} />
          <Datum label={volume.usd !== null ? 'Vol 24h' : 'Volume'} value={volume.value} />
          <Datum label="Holders" value={num(coin.holders)} />
        </div>
        <div className="mt-auto flex items-center justify-between border-t border-hairline pt-2.5 font-mono text-caption text-mute">
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            {pair ? <PairKindIcon pair={pair} size={12} className="shrink-0" /> : null}
            <span className="truncate">vs {coin.pairedSymbol}</span>
          </span>
          <span className="shrink-0">{coinTaxLabel(coin)} tax</span>
        </div>
      </Link>
    </CardTilt>
  );
}

const GRID = 'grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4';

/**
 * The list of coins without an agent: its own tab on the home page, never mixed into the agent lists. One filter (coins
 * with privacy) and one sort, both in the address so a view can be shared as a link.
 */
export function CoinsFeed({ filters }: { filters: CoinListFilters }) {
  const router = useRouter();
  const feed = useCoinFeed(filters);
  const now = useNow();
  const coins = useMemo(() => {
    const seen = new Set<string>();
    return (feed.data?.pages.flatMap((p) => p.items) ?? []).filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
  }, [feed.data]);
  const go = (next: CoinListFilters) => router.replace(coinListHref(next), { scroll: false });

  return (
    <div className="flex flex-col gap-4" data-testid="coins-feed">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5" role="group" aria-label="Which coins">
          {(
            [
              { label: 'All', on: !filters.privacy, next: { ...filters, privacy: undefined } },
              { label: 'With privacy', on: !!filters.privacy, next: { ...filters, privacy: true } },
            ] as const
          ).map((chip) => (
            <button
              key={chip.label}
              type="button"
              aria-pressed={chip.on}
              onClick={() => go(chip.next)}
              className={cn('h-7 rounded-sm border px-2.5 text-caption transition-colors duration-150', chip.on ? 'border-ink bg-ink text-on-ink' : 'border-hairline text-mute hover:border-hairline-strong hover:text-ink')}
            >
              {chip.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor="coin-sort" className="whitespace-nowrap text-caption text-mute">
            Sort by
          </label>
          <Select id="coin-sort" className="w-40" value={filters.sort ?? 'bumped'} options={COIN_SORTS.map((s) => ({ value: s.id, label: s.label }))} onValueChange={(v) => go({ ...filters, sort: v as CoinSort })} />
        </div>
      </div>
      <p className="text-caption text-mute" data-testid="coins-note">
        Coins launched without an agent. Each trades on its own pool with the tax its creator set; some let holders keep a private balance.
      </p>
      {feed.isPending ? (
        <div className={GRID} aria-busy="true" aria-label="Loading coins">
          {Array.from({ length: 8 }, (_, i) => (
            <TokenCardSkeleton key={i} />
          ))}
        </div>
      ) : feed.isError ? (
        <Empty action={<Button onClick={() => void feed.refetch()}>Retry</Button>}>The indexer did not respond. Retry in a moment.</Empty>
      ) : coins.length === 0 ? (
        <Empty>{filters.privacy ? 'No coin with privacy has launched yet.' : 'No coin without an agent has launched yet.'}</Empty>
      ) : (
        <>
          <div className={GRID} data-testid="coins-grid">
            {coins.map((c) => (
              <CoinCard key={c.id} coin={c} now={now} />
            ))}
          </div>
          <div className="flex justify-center py-6">
            {feed.hasNextPage ? (
              <Button variant="secondary" onClick={() => void feed.fetchNextPage()} loading={feed.isFetchingNextPage} loadingLabel="Loading…">
                Load more
              </Button>
            ) : (
              <span className="font-mono text-caption text-mute">{coins.length} coins</span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
