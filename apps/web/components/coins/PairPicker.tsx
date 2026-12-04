'use client';

import { useState } from 'react';
import type { Address } from 'viem';
import { offeredPairs, pairByAddress, pairGroups, pairOffered, type LaunchPair, type PairGroupId, type PairStates } from '@/lib/coins/pairs';
import { shortAddr } from '@/lib/format';
import { Input } from '@/components/ui/Field';
import { CandlestickIcon, CoinsIcon } from '@/components/ui/GlyphIcons';
import { CheckIcon, SearchIcon } from '@/components/ui/Icons';
import { cn } from '@/components/ui/cn';

const GROUP_ICON: Record<PairGroupId, typeof CoinsIcon> = { main: CoinsIcon, crypto: CoinsIcon, stock: CandlestickIcon };

export function PairKindIcon({ pair, size = 16, className }: { pair: Pick<LaunchPair, 'kind'>; size?: number; className?: string }) {
  const Icon = pair.kind === 'stock' ? CandlestickIcon : CoinsIcon;
  return <Icon size={size} className={className} />;
}

/**
 * The pair picker of a coin without an agent: one radio group over every pair open for new coins, all shown at once as
 * ticker chips in groups (ETH and USDC, crypto tokens, stock tokens), filtered live by ticker, name or address. Open
 * means a pair with a dollar price on Bootr (`@bootr/shared/pair-prices`) that the launcher has not blocked and the
 * factory still has (`states`); while the chain has not answered, every priced pair is shown and the launcher's own
 * check, when the launch is simulated, has the last word.
 */
export function PairPicker({
  value,
  onChange,
  states,
  checking,
  unanswered,
}: {
  value: Address;
  onChange: (pair: LaunchPair) => void;
  states: PairStates | null;
  /** The chain is being asked which pairs are open. */
  checking?: boolean;
  /** The chain answered nothing about the pairs (a wrong network, a launcher that cannot be read). */
  unanswered?: boolean;
}) {
  const [query, setQuery] = useState('');
  const groups = pairGroups(query, states);
  const offered = offeredPairs(states).length;
  const selected = pairByAddress(value);
  const selectedOpen = !!selected && pairOffered(selected, states);
  const shown = groups.reduce((n, g) => n + g.pairs.length, 0);

  return (
    <fieldset className="min-w-0" data-testid="pair-picker">
      <legend className="mb-1.5 text-caption font-medium text-ink">Paired with</legend>
      <div className="flex items-center gap-3 rounded-sm border border-hairline bg-canvas-soft px-3 py-2.5" data-testid="pair-selected" data-open={selectedOpen ? 'true' : 'false'}>
        {selected ? (
          <>
            <PairKindIcon pair={selected} size={18} className="shrink-0 text-body" />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-sm font-medium text-ink">{selected.symbol}</span>
                <span className="truncate text-caption text-mute">{selected.name}</span>
              </div>
              <div className={cn('text-micro', selectedOpen ? 'text-mute' : 'text-danger')}>
                {selectedOpen ? (selected.kind === 'stock' ? 'Stock token' : BigInt(selected.address) === 0n ? 'Native ETH' : shortAddr(selected.address)) : 'Not open for new coins right now'}
              </div>
            </div>
          </>
        ) : (
          <span className="text-sm text-mute">Pick a pair below.</span>
        )}
      </div>

      <div className="relative mt-2">
        <SearchIcon size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-mute" />
        <Input
          type="search"
          aria-label="Search pairs"
          placeholder={`Search ${offered} pairs by ticker, name or address`}
          className="pl-8"
          value={query}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          data-testid="pair-search"
        />
      </div>

      {/* Every open pair at once, no inner scroll: a grid of ticker chips per group (two columns on a phone). */}
      <div className="mt-3 flex flex-col gap-3" data-testid="pair-list" data-shown={shown}>
        {groups.length === 0 ? (
          <p className="rounded-sm border border-hairline px-3 py-4 text-caption text-mute">No pair matches &ldquo;{query.trim()}&rdquo;.</p>
        ) : (
          groups.map((g) => {
            const Icon = GROUP_ICON[g.id];
            return (
              <div key={g.id} role="radiogroup" aria-label={g.label} data-testid={`pair-group-${g.id}`}>
                <div className="mb-1.5 flex items-center gap-1.5 text-micro font-medium text-mute">
                  <Icon size={12} />
                  <span>{g.label}</span>
                  <span className="font-mono tabular">{g.total}</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-[repeat(auto-fill,minmax(132px,1fr))]">
                  {g.pairs.map((p) => {
                    const on = selected?.address === p.address;
                    return (
                      <label
                        key={p.address}
                        title={`${p.symbol}: ${p.name}`}
                        data-testid="pair-chip"
                        data-selected={on ? 'true' : 'false'}
                        className={cn(
                          'relative flex min-w-0 cursor-pointer flex-col rounded-sm border px-2.5 py-1.5 transition-colors duration-150 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-accent',
                          on ? 'border-ink bg-canvas-sub' : 'border-hairline hover:border-hairline-strong hover:bg-canvas-sub',
                        )}
                      >
                        <input type="radio" name="pair" value={p.address} checked={on} onChange={() => onChange(p)} aria-label={`${p.symbol}, ${p.name}`} className="sr-only" />
                        <span className="flex items-center justify-between gap-1">
                          <span className="truncate font-mono text-sm font-medium text-ink">{p.symbol}</span>
                          {on ? <CheckIcon size={12} className="shrink-0 text-ink" aria-hidden="true" /> : null}
                        </span>
                        <span className="truncate text-micro text-mute">{p.name}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
      <p className="mt-1.5 text-caption text-mute" data-testid="pair-note">
        {checking
          ? 'Checking which pairs are open…'
          : unanswered
            ? 'The chain did not say which pairs are open, so every pair with a dollar price is shown. The launch checks the pair again before anything is sent.'
            : 'Listed: the pairs with a dollar price on Bootr that are open for new coins. The coin trades against this asset for good, and its tax, rewards and dividends are paid in it.'}
      </p>
    </fieldset>
  );
}
