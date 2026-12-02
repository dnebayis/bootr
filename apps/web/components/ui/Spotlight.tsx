'use client';

import type { PointerEvent, ReactNode } from 'react';
import { useMediaQuery, useReducedMotion } from '@/lib/hooks';
import { cn } from './cn';

/**
 * A soft light that follows the pointer across a card: a radial wash of `ink` at 5% (white on the dark canvas, black on
 * the light one: no hue, no accent), 220px wide, fading in on hover and out on leave in `duration-fast`. It answers the
 * pointer and nothing else: nothing moves while the pointer rests or while the user types.
 *
 * Off, and rendered as a plain wrapper with no handlers and no layer, under `prefers-reduced-motion`, on touch and
 * coarse pointers, and on the server and the first client render. The position is written to two CSS variables on the
 * element itself: no React state per move, no animation frame loop.
 *
 * Wrap the card and pass its radius in `className` (the layer clips to `rounded-[inherit]`); the card's own border,
 * focus ring and content are untouched. Do not put it on forms or tables.
 *
 * Adapted from React Bits' "Spotlight Card" (https://reactbits.dev, github.com/DavidHDev/react-bits), cut down to the
 * one pointer-following wash and moved onto Bootr's tokens.
 *
 *   MIT + Commons Clause License Condition v1.0. Copyright (c) 2026 David Haz.
 *   Permission is granted, free of charge, to use, copy, modify, merge, publish and distribute the Software as part of
 *   an application, website or product, provided this copyright notice and permission notice are included in all
 *   copies or substantial portions of the Software; the components themselves may not be sold, sublicensed or
 *   redistributed, whether alone, in a bundle, or as a ported version. The Software is provided "as is", without
 *   warranty of any kind.
 */
export function Spotlight({ children, className }: { children: ReactNode; className?: string }) {
  const reduced = useReducedMotion();
  const fine = useMediaQuery('(hover: hover) and (pointer: fine)');
  if (reduced || !fine) return <div className={cn('relative', className)}>{children}</div>;

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return;
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--spot-x', `${(e.clientX - r.left).toFixed(0)}px`);
    el.style.setProperty('--spot-y', `${(e.clientY - r.top).toFixed(0)}px`);
  };

  return (
    <div className={cn('group/spot relative', className)} onPointerMove={onPointerMove} data-spotlight="on">
      {children}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-[inherit] opacity-0 transition-opacity duration-150 ease-base group-hover/spot:opacity-100"
        style={{ background: 'radial-gradient(220px circle at var(--spot-x, 50%) var(--spot-y, 50%), color-mix(in srgb, var(--ink) 5%, transparent), transparent 70%)' }}
      />
    </div>
  );
}
