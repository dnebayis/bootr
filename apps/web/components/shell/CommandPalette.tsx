'use client';

import { Command } from 'cmdk';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useSearch } from '@/lib/indexer';
import { plainCoinsOn } from '@/lib/coins/feature';
import { useCoinSearch } from '@/lib/coins/indexer';
import { coinDollars, coinMarketCap } from '@/lib/coins/view';
import { PlainMark } from '@/components/coins/PlainMark';
import { shortAddr, usd } from '@/lib/format';
import { OPEN_SEARCH_EVENT } from './search-events';
import { NAV_ITEMS } from './nav-items';
import { TokenImage } from '@/components/ui/TokenImage';

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const router = useRouter();
  const search = useSearch(debounced);
  const coinSearch = useCoinSearch(debounced, plainCoinsOn);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = (e: Event) => {
      const q = (e as CustomEvent<{ query?: string }>).detail?.query ?? '';
      setQuery(q);
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_SEARCH_EVENT, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_SEARCH_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 150);
    return () => clearTimeout(t);
  }, [query]);

  const go = (href: string) => {
    setOpen(false);
    setQuery('');
    router.push(href);
  };

  // Both kinds of coin, largest dollar market cap first; a plain coin without a dollar figure after the rest.
  const results = [
    ...(search.data ?? []).map((t) => ({ kind: 'agent' as const, id: t.id, cap: t.marketCapUsd, token: t })),
    ...(plainCoinsOn ? (coinSearch.data ?? []) : []).map((c) => ({ kind: 'plain' as const, id: c.id, cap: coinDollars(c)?.marketCapUsd ?? -Infinity, coin: c })),
  ].sort((a, b) => b.cap - a.cap);
  const fetching = search.isFetching || (plainCoinsOn && coinSearch.isFetching);

  return (
    <Command.Dialog
      open={open}
      onOpenChange={setOpen}
      label="Search tokens"
      shouldFilter={false}
      overlayClassName="fixed inset-0 z-50 bg-black/40"
      contentClassName="fixed left-1/2 top-[12vh] z-50 w-[min(560px,calc(100vw-32px))] -translate-x-1/2 overflow-hidden rounded-lg border border-hairline bg-canvas shadow-[0_1px_1px_#00000005,0_8px_16px_-4px_#0000000a,0_24px_32px_-8px_#0000001f]"
    >
      <div className="flex items-center gap-2 border-b border-hairline px-4">
        <Command.Input
          value={query}
          onValueChange={setQuery}
          placeholder="Search by name, $symbol, address or @handle"
          className="h-12 w-full bg-transparent text-sm text-ink placeholder:text-mute focus:outline-none"
        />
        <kbd className="rounded-xs border border-hairline px-1 font-mono text-micro text-mute">esc</kbd>
      </div>
      <Command.List className="max-h-[min(420px,60vh)] overflow-y-auto p-2">
        {debounced && !fetching && results.length === 0 ? (
          <Command.Empty className="px-3 py-8 text-center text-sm text-mute">No tokens match “{debounced}”.</Command.Empty>
        ) : null}
        {results.length > 0 ? (
          <Command.Group heading="Tokens" className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-caption [&_[cmdk-group-heading]]:text-mute">
            {results.map((r) =>
              r.kind === 'agent' ? (
                <Command.Item
                  key={r.id}
                  value={r.id}
                  onSelect={() => go(`/token/${r.id}`)}
                  className="flex cursor-pointer items-center gap-3 rounded-sm px-2 py-2 data-[selected=true]:bg-canvas-sub data-[selected=true]:shadow-[inset_2px_0_0_var(--accent)]"
                >
                  <TokenImage src={r.token.image} symbol={r.token.symbol} size={24} className="rounded-xs" />
                  <span className="min-w-0 flex-1 truncate text-sm text-ink">
                    {r.token.name} <span className="font-mono text-caption text-mute">${r.token.symbol}</span>
                  </span>
                  {r.token.xHandle ? <span className="hidden font-mono text-caption text-mute sm:inline">@{r.token.xHandle}</span> : null}
                  <span className="font-mono text-caption text-mute tabular">{usd(r.token.marketCapUsd)}</span>
                  <span className="hidden font-mono text-caption text-mute sm:inline">{shortAddr(r.id, 4, 4)}</span>
                </Command.Item>
              ) : (
                <Command.Item
                  key={r.id}
                  value={r.id}
                  onSelect={() => go(`/coin/${r.id}`)}
                  data-testid="search-plain-coin"
                  className="flex cursor-pointer items-center gap-3 rounded-sm px-2 py-2 data-[selected=true]:bg-canvas-sub data-[selected=true]:shadow-[inset_2px_0_0_var(--accent)]"
                >
                  <TokenImage src={r.coin.image} symbol={r.coin.symbol} size={24} className="rounded-xs" />
                  <span className="min-w-0 flex-1 truncate text-sm text-ink">
                    {r.coin.name} <span className="font-mono text-caption text-mute">${r.coin.symbol}</span>
                  </span>
                  <PlainMark className="shrink-0" />
                  <span className="font-mono text-caption text-mute tabular">{coinMarketCap(r.coin).value}</span>
                  <span className="hidden font-mono text-caption text-mute sm:inline">{shortAddr(r.id, 4, 4)}</span>
                </Command.Item>
              ),
            )}
          </Command.Group>
        ) : null}
        {!debounced ? (
          <Command.Group heading="Go to" className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-caption [&_[cmdk-group-heading]]:text-mute">
            {NAV_ITEMS.map((n) => (
              <Command.Item
                key={n.href}
                value={n.href}
                onSelect={() => go(n.href)}
                className="flex cursor-pointer items-center rounded-sm px-2 py-2 text-sm text-ink data-[selected=true]:bg-canvas-sub data-[selected=true]:shadow-[inset_2px_0_0_var(--accent)]"
              >
                {n.label}
              </Command.Item>
            ))}
          </Command.Group>
        ) : null}
      </Command.List>
    </Command.Dialog>
  );
}
