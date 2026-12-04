/**
 * The coin page's chart, pure parts: which units a chart can show, its candles in the chosen unit, the price range and
 * the labels. No React. The candles come from the indexer's `GET /coin/:id/chart` (`lib/coins/types.ts` `CoinChart`).
 */
import { formatUnits } from 'viem';
import type { CoinCandle, CoinChart } from './types';

/** `usd`, or the pair token (`pair`). */
export type ChartUnit = 'usd' | 'pair';

/** One candle as drawn: prices and volume in one unit. */
export type DrawnCandle = { t: number; o: number; h: number; l: number; c: number; volume: number; trades: number };

/** The units a chart offers, dollars first when the pair has a price. */
export function chartUnits(chart: Pick<CoinChart, 'usdAt'> | null | undefined): ChartUnit[] {
  return chart?.usdAt ? ['usd', 'pair'] : ['pair'];
}

/** The candles in a unit. Dollars fall back to the pair token when the chart has none. */
export function drawnCandles(chart: Pick<CoinChart, 'candles' | 'usdAt'>, unit: ChartUnit, pairedDecimals: number): DrawnCandle[] {
  const usd = unit === 'usd' && chart.usdAt !== null;
  return chart.candles.map((k: CoinCandle) => {
    const p = usd && k.usd ? k.usd : k;
    const volume = usd ? (k.volumeUsd ?? 0) : Number(formatUnits(BigInt(k.volumeQuote), pairedDecimals));
    return { t: k.t, o: p.o, h: p.h, l: p.l, c: p.c, volume, trades: k.trades };
  });
}

/** The price range to draw: every low and high with 8% room above and below; a flat series gets room of its own. */
export function priceRange(candles: readonly DrawnCandle[]): { min: number; max: number } | null {
  if (candles.length === 0) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const k of candles) {
    min = Math.min(min, k.l);
    max = Math.max(max, k.h);
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  const span = max - min || Math.abs(max) * 0.1 || 1;
  return { min: Math.max(0, min - span * 0.08), max: max + span * 0.08 };
}

/** A price on the axis or in the tooltip: three significant digits, however small. */
export function axisPrice(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  if (Math.abs(v) >= 1000) return v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  return v.toLocaleString('en-US', { maximumSignificantDigits: 3, maximumFractionDigits: 20 });
}

/** A candle's start as the chart labels it: the time of day for candles under a day, the date otherwise (UTC). */
export function candleLabel(t: number, intervalSeconds: number): string {
  const iso = new Date(t * 1000).toISOString();
  return intervalSeconds >= 86_400 ? iso.slice(5, 10) : `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
}
