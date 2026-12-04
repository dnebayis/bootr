'use client';

import Link from 'next/link';
import type { Coin } from '@/lib/coins/types';
import { pairByAddress } from '@/lib/coins/pairs';
import { coinMarketCap, coinTaxLabel, coinVolume } from '@/lib/coins/view';
import { age, num } from '@/lib/format';
import { CardTilt } from '@/components/tokens/TokenCard';
import { TokenImage } from '@/components/ui/TokenImage';
import { cn } from '@/components/ui/cn';
import { PairKindIcon } from './PairPicker';
import { PlainMark } from './PlainMark';
import { PrivacyMark } from './PrivacyMark';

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
 * pair where the agent's status is and a small mark on a coin with privacy. In a list of both kinds (`mixed`) it carries the
 * Plain coin mark where an agent coin shows its agent, and floats like the agent cards. It tilts toward the pointer.
 */
export function CoinCard({ coin, now, mixed = false, flash = false }: { coin: Coin; now: number; mixed?: boolean; flash?: boolean }) {
  const cap = coinMarketCap(coin);
  const volume = coinVolume(coin);
  const pair = pairByAddress(coin.pairedToken);
  return (
    <CardTilt floatSeed={mixed ? coin.id : undefined}>
      <Link
        href={`/coin/${coin.id}`}
        data-testid="coin-card"
        data-privacy={coin.privacy ? 'true' : 'false'}
        className={cn(
          'group flex h-[164px] flex-col gap-3 rounded-md border border-edge bg-canvas p-4 transition-colors duration-150 ease-base hover:border-accent',
          flash && 'animate-flash',
        )}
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
          {/* Among agent coins, where their agent's status sits: what kind of coin this is. */}
          {mixed ? <PlainMark className="shrink-0" /> : null}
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
