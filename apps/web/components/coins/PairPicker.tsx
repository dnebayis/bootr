'use client';

import { useState } from 'react';
import type { Address } from 'viem';
import { LAUNCH_PAIRS } from '@bootr/shared/launch-pairs';
import { pairByAddress, pairGroups, pairOffered, type LaunchPair, type PairGroupId, type PairStates } from '@/lib/coins/pairs';
import { shortAddr } from '@/lib/format';
import { Input } from '@/components/ui/Field';
import { CandlestickIcon, CoinsIcon } from '@/components/ui/GlyphIcons';
import { SearchIcon } from '@/components/ui/Icons';
import { cn } from '@/components/ui/cn';

/** Rows shown per group before the creator searches (the stock group alone has 438). */
const GROUP_LIMIT = 24;

const GROUP_ICON: Record<PairGroupId, typeof CoinsIcon> = { main: CoinsIcon, crypto: CoinsIcon, stock: CandlestickIcon };

export function PairKindIcon({ pair, size = 16, className }: { pair: Pick<LaunchPair, 'kind'>; size?: number; className?: string }) {
  const Icon = pair.kind === 'stock' ? CandlestickIcon : CoinsIcon;
  return <Icon size={size} className={className} />;
}

/**
 * The pair picker of a coin without an agent: one radio group over every pair the chain still offers, searchable by
 * ticker, name or address, grouped (ETH and USDC, crypto tokens, stock tokens). A pair the launcher has blocked or the
 * factory no longer has is not in the list (`states`); while the chain has not answered, the whole list is shown and
 * the launcher's own check, when the launch is simulated, has the last word.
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
  const searching = query.trim() !== '';
  const groups = pairGroups(query, states, searching ? {} : { limit: GROUP_LIMIT });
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
          placeholder={`Search ${LAUNCH_PAIRS.length} pairs by ticker, name or address`}
          className="pl-8"
          value={query}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          data-testid="pair-search"
        />
      </div>

      <div className="mt-2 max-h-72 overflow-y-auto rounded-sm border border-hairline" data-testid="pair-list" data-shown={shown}>
        {groups.length === 0 ? (
          <p className="px-3 py-4 text-caption text-mute">No pair matches &ldquo;{query.trim()}&rdquo;.</p>
        ) : (
          groups.map((g) => {
            const Icon = GROUP_ICON[g.id];
            return (
              <div key={g.id} role="group" aria-label={g.label} data-testid={`pair-group-${g.id}`}>
                <div className="sticky top-0 z-[1] flex items-center justify-between gap-3 border-b border-hairline bg-canvas-soft px-3 py-1.5 text-micro font-medium text-mute">
                  <span className="flex items-center gap-1.5">
                    <Icon size={12} />
                    {g.label}
                  </span>
                  <span className="font-mono tabular">{g.total}</span>
                </div>
                {g.pairs.map((p) => {
                  const on = selected?.address === p.address;
                  return (
                    <label
                      key={p.address}
                      className={cn(
                        'flex cursor-pointer items-center gap-3 border-b border-hairline px-3 py-1.5 text-sm transition-colors duration-150 last:border-b-0 hover:bg-canvas-sub has-[:focus-visible]:bg-canvas-sub has-[:focus-visible]:shadow-[inset_2px_0_0_var(--accent)]',
                        on && 'bg-canvas-sub',
                      )}
                    >
                      <input type="radio" name="pair" value={p.address} checked={on} onChange={() => onChange(p)} className="sr-only" />
                      <span className="w-20 shrink-0 truncate font-mono text-ink">{p.symbol}</span>
                      <span className="min-w-0 flex-1 truncate text-caption text-mute">{p.name}</span>
                      {on ? <span className="shrink-0 text-micro font-medium text-ink">Selected</span> : null}
                    </label>
                  );
                })}
                {g.total > g.pairs.length ? (
                  <p className="border-b border-hairline px-3 py-1.5 text-micro text-mute last:border-b-0">
                    {g.pairs.length} of {g.total} shown. Search to find the rest.
                  </p>
                ) : null}
              </div>
            );
          })
        )}
      </div>
      <p className="mt-1.5 text-caption text-mute" data-testid="pair-note">
        {checking
          ? 'Checking which pairs are open…'
          : unanswered
            ? 'The chain did not say which pairs are open, so the whole list is shown. The launch checks the pair again before anything is sent.'
            : 'Only pairs that are open for new coins are listed. The coin trades against this asset for good, and its tax, rewards and dividends are paid in it.'}
      </p>
    </fieldset>
  );
}
