'use client';

import { useState, useSyncExternalStore } from 'react';
import dynamic from 'next/dynamic';
import { BotIcon, CoinsIcon } from '@/components/ui/GlyphIcons';
import { CheckIcon } from '@/components/ui/Icons';
import { Spotlight } from '@/components/ui/Spotlight';
import { cn } from '@/components/ui/cn';
import { Skeleton } from '@/components/ui/Skeleton';
import { LaunchForm } from './LaunchForm';

/** Loaded when chosen: the form without an agent carries the list of pairs, which the agent form never needs. */
const CoinLaunchForm = dynamic(() => import('@/components/coins/CoinLaunchForm').then((m) => m.CoinLaunchForm), {
  ssr: false,
  loading: () => (
    <div className="flex flex-col gap-4 pb-16" aria-busy="true" aria-label="Loading the form">
      <Skeleton className="h-40 w-full" />
      <Skeleton className="h-64 w-full" />
    </div>
  ),
});

export type LaunchKindChoice = 'agent' | 'plain';

const CARDS: readonly { id: LaunchKindChoice; label: string; lead: string; points: readonly string[]; Icon: typeof BotIcon }[] = [
  {
    id: 'agent',
    label: 'With an agent',
    lead: 'A coin with an agent that runs it: it posts from its own X account and keeps its own treasury.',
    points: ['You choose its mind, its job and its character', 'A share of every trade pays for its thinking', 'It posts and replies on X by itself'],
    Icon: BotIcon,
  },
  {
    id: 'plain',
    label: 'Without an agent',
    lead: 'A coin and its pool. It trades on its own.',
    points: ['Pair it with ETH, USDC, or another crypto or stock token', 'Optional privacy: holders can keep a private balance', 'You set the tax and who receives it'],
    Icon: CoinsIcon,
  },
];

const SUBTITLE: Record<LaunchKindChoice, string> = {
  agent: 'One transaction: the coin, its pool, its agent treasury and a locked fee split.',
  plain: 'One transaction: the coin, its pool and its tax split.',
};

const noopSubscribe = () => () => {};
const readSearch = () => window.location.search;
const noSearch = () => '';

/** The choice a link asks for: `/launch?kind=plain` opens the form without an agent. Anything else is the agent form. */
export function launchKindOf(search: string): LaunchKindChoice {
  return new URLSearchParams(search).get('kind') === 'plain' ? 'plain' : 'agent';
}

/**
 * The launch page where coins without an agent are switched on (`lib/coins/feature.ts`): the page's first choice, with
 * an agent or without one, then the form of that choice. "With an agent" is `LaunchForm` exactly as the page renders
 * it where the switch is off; this component is not mounted there at all.
 */
export function LaunchEntry() {
  const search = useSyncExternalStore(noopSubscribe, readSearch, noSearch);
  const [picked, setPicked] = useState<LaunchKindChoice | null>(null);
  const kind = picked ?? launchKindOf(search);

  const choose = (next: LaunchKindChoice) => {
    setPicked(next);
    // Keep the address in step, so the choice survives a reload and can be shared as a link.
    const url = new URL(window.location.href);
    if (next === 'plain') url.searchParams.set('kind', 'plain');
    else url.searchParams.delete('kind');
    window.history.replaceState(null, '', url);
  };

  return (
    <div className="mx-auto max-w-[960px]">
      <div className="flex flex-col gap-1 pb-8">
        <h1 className="text-display-lg font-semibold text-ink">Launch</h1>
        <p className="text-sm text-mute" data-testid="launch-subtitle">
          {SUBTITLE[kind]}
        </p>
      </div>
      <fieldset className="pb-8" data-testid="launch-kind-choice">
        <legend className="text-display-sm font-semibold text-ink">What are you launching?</legend>
        <p className="mt-1 text-sm text-mute">Both are coins on Base with their own Uniswap pool. This choice is permanent for the coin.</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {CARDS.map(({ id, label, lead, points, Icon }) => {
            const selected = kind === id;
            return (
              <Spotlight key={id} className="rounded-md">
                <label
                  data-testid={`launch-kind-${id}`}
                  data-selected={selected ? 'true' : 'false'}
                  className={cn(
                    'flex h-full cursor-pointer flex-col gap-2 rounded-md border bg-canvas p-4 transition-colors duration-150 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
                    selected ? 'border-ink' : 'border-hairline hover:border-hairline-strong',
                  )}
                >
                  <input type="radio" name="launch-kind" value={id} checked={selected} onChange={() => choose(id)} className="sr-only" />
                  <span className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-2 text-base font-semibold tracking-tight text-ink">
                      <Icon size={18} className="text-body" />
                      {label}
                    </span>
                    <span
                      aria-hidden="true"
                      className={cn('flex size-5 shrink-0 items-center justify-center rounded-full border', selected ? 'border-ink bg-ink text-on-ink' : 'border-hairline-strong text-transparent')}
                    >
                      <CheckIcon size={12} />
                    </span>
                  </span>
                  <span className="text-sm text-body">{lead}</span>
                  <ul className="mt-1 flex flex-col gap-1 text-caption text-mute">
                    {points.map((point) => (
                      <li key={point} className="flex gap-2">
                        <span aria-hidden="true">·</span>
                        <span>{point}</span>
                      </li>
                    ))}
                  </ul>
                </label>
              </Spotlight>
            );
          })}
        </div>
      </fieldset>
      {kind === 'plain' ? <CoinLaunchForm /> : <LaunchForm />}
    </div>
  );
}
