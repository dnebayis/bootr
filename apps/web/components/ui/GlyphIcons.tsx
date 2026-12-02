/**
 * A few icons on a 24-unit grid, for the marks `Icons.tsx` (16-unit, hand-drawn) does not have: privacy, the kinds of
 * pair, a coin with and without an agent, holders, the burn. Drawn at 16px by default, where the 1.5-unit stroke lands
 * at 1px, the weight of the site's own set. Stroke is `currentColor`; decorative unless a `title` is passed.
 *
 * The path geometry is copied from chatcn icons 0.4.0 (https://chatcn.dev/docs/icons), names as in that set.
 *
 *   chatcn License. Copyright (c) 2026 Aaditya Chowdhury. All rights reserved.
 *   Free to use and copy into personal and commercial projects and to ship inside an end product, including one whose
 *   source is public; not to be redistributed as a standalone icon set, UI kit or similar, published to a registry, or
 *   used to build a product that competes with chatcn; this notice stays with the copy. Full text:
 *   https://chatcn.dev/docs/license. The geometry chatcn shares with NeonKit is also under NeonKit's MIT licence
 *   (https://github.com/AadiXC0DE/NeonKit).
 */
import type { ReactNode, SVGProps } from 'react';

type GlyphProps = Omit<SVGProps<SVGSVGElement>, 'children'> & { size?: number; title?: string };

function Glyph({ size = 16, title, children, ...rest }: GlyphProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      {...rest}
    >
      {children}
    </svg>
  );
}

/** `lock`: privacy, a private balance. */
export const LockIcon = (p: GlyphProps) => (
  <Glyph {...p}>
    <path d="M7 10.5L17 10.5A3 3 0 0 1 20 13.5L20 18A3 3 0 0 1 17 21L7 21A3 3 0 0 1 4 18L4 13.5A3 3 0 0 1 7 10.5Z" />
    <path d="M8 7.5L8 7A4 4 0 0 1 12 3A4 4 0 0 1 16 7L16 7.5" />
  </Glyph>
);

/** `eye-off`: what is hidden. */
export const EyeOffIcon = (p: GlyphProps) => (
  <Glyph {...p}>
    <path d="M4 4L20 20" />
    <path d="M14.24 18.25A10.19 10.19 0 0 1 2.77 12.64A1.5 1.5 0 0 1 2.77 11.36A10.19 10.19 0 0 1 4.47 8.82" />
    <path d="M9.76 5.75A10.19 10.19 0 0 1 21.23 11.36A1.5 1.5 0 0 1 21.23 12.64A10.19 10.19 0 0 1 19.53 15.18" />
    <path d="M11.36 14.93A3 3 0 0 1 9.07 12.64" />
    <path d="M12.64 9.07A3 3 0 0 1 14.93 11.36" />
  </Glyph>
);

/** `coins`: a coin, a crypto pair. */
export const CoinsIcon = (p: GlyphProps) => (
  <Glyph {...p}>
    <path d="M15 9A6 6 0 1 1 3 9A6 6 0 1 1 15 9Z" />
    <path d="M17.95 10.02A6 6 0 0 1 21.5 15.5A6 6 0 0 1 10.02 17.95" />
  </Glyph>
);

/** `chart-candlestick`: a stock pair. */
export const CandlestickIcon = (p: GlyphProps) => (
  <Glyph {...p}>
    <path d="M3 3L3 18A3 3 0 0 0 6 21L21 21" />
    <path d="M9 4.75L9 7.75" />
    <path d="M8.25 7.75L9.75 7.75A1.25 1.25 0 0 1 11 9L11 13.5A1.25 1.25 0 0 1 9.75 14.75L8.25 14.75A1.25 1.25 0 0 1 7 13.5L7 9A1.25 1.25 0 0 1 8.25 7.75Z" />
    <path d="M9 14.75L9 17.5" />
    <path d="M17 3L17 5" />
    <path d="M16.25 5L17.75 5A1.25 1.25 0 0 1 19 6.25L19 11.75A1.25 1.25 0 0 1 17.75 13L16.25 13A1.25 1.25 0 0 1 15 11.75L15 6.25A1.25 1.25 0 0 1 16.25 5Z" />
    <path d="M17 13L17 16" />
  </Glyph>
);

/** `bot`: a coin with an agent. */
export const BotIcon = (p: GlyphProps) => (
  <Glyph {...p}>
    <path d="M7 8L17 8A3 3 0 0 1 20 11L20 17.5A3 3 0 0 1 17 20.5L7 20.5A3 3 0 0 1 4 17.5L4 11A3 3 0 0 1 7 8Z" />
    <path d="M11.1 4.5A0.9 0.9 0 1 0 12.9 4.5A0.9 0.9 0 1 0 11.1 4.5Z" />
    <path d="M9 12.75L9 15" />
    <path d="M15 12.75L15 15" />
  </Glyph>
);

/** `users`: holders. */
export const UsersIcon = (p: GlyphProps) => (
  <Glyph {...p}>
    <path d="M13 7.75A4 4 0 1 1 5 7.75A4 4 0 1 1 13 7.75Z" />
    <path d="M2.5 21L2.5 19.5A4 4 0 0 1 6.5 15.5L11.5 15.5A4 4 0 0 1 15.5 19.5L15.5 21" />
    <path d="M15.52 3.76A3.5 3.5 0 0 1 19.25 7.25A3.5 3.5 0 0 1 16.04 10.74" />
    <path d="M21.25 21L21.25 17.25A3.75 3.75 0 0 0 17.5 13.5" />
  </Glyph>
);

/** `flame`: the burn. */
export const FlameIcon = (p: GlyphProps) => (
  <Glyph {...p}>
    <path d="M12 2.5C13 6.5 18.5 9.5 18.5 14.5A6.5 6.5 0 0 1 5.5 14.5C5.5 12 6.5 10.5 8 9.5C8 12 9.5 13 10.75 13C10.75 10 9.5 7.5 12 2.5Z" />
  </Glyph>
);
