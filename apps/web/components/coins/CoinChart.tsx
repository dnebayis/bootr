'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { useCoinChart } from '@/lib/coins/indexer';
import { axisPrice, candleLabel, chartUnits, drawnCandles, priceRange, type ChartUnit } from '@/lib/coins/chart';
import { CHART_INTERVAL_SECONDS, type Coin, type CoinChartInterval } from '@/lib/coins/types';
import { num } from '@/lib/format';
import { cn } from '@/components/ui/cn';

const INTERVALS: { id: CoinChartInterval; label: string }[] = [
  { id: '5m', label: '5m' },
  { id: '15m', label: '15m' },
  { id: '1h', label: '1h' },
  { id: '4h', label: '4h' },
  { id: '1d', label: '1D' },
];

/** Room for the price labels on the right and the time labels below. */
const PAD = { top: 12, right: 64, bottom: 22, left: 8 };
/** The share of the plot the volume bars take, at the bottom. */
const VOLUME_SHARE = 0.18;

function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const b = el.getBoundingClientRect();
      setSize({ w: Math.floor(b.width), h: Math.floor(b.height) });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

function Segment<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { id: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-sm border border-hairline bg-canvas p-0.5">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={o.id === value}
          onClick={() => onChange(o.id)}
          className={cn('h-6 rounded-xs px-2 font-mono text-caption transition-colors duration-150', o.id === value ? 'bg-ink text-on-ink' : 'text-mute hover:text-ink')}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * The plain coin page's price chart, in the frame the agent coin page's chart has: candles from the coin's own trades
 * (the indexer's `GET /coin/:id/chart`), volume under them, a choice of candle width, and dollars or the pair token. A
 * coin with no trade shows an empty chart that says so.
 */
export function CoinChart({ coin }: { coin: Pick<Coin, 'id' | 'pairedSymbol' | 'pairedDecimals' | 'symbol'> }) {
  const [interval, setCandleWidth] = useState<CoinChartInterval>('15m');
  const [unitChoice, setUnit] = useState<ChartUnit>('usd');
  const chart = useCoinChart(coin.id, interval);
  const units = chartUnits(chart.data);
  const unit: ChartUnit = units.includes(unitChoice) ? unitChoice : units[0]!;
  const candles = chart.data ? drawnCandles(chart.data, unit, coin.pairedDecimals) : [];
  const range = priceRange(candles);
  const [box, { w, h }] = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);

  const step = CHART_INTERVAL_SECONDS[interval];
  const plotW = Math.max(0, w - PAD.left - PAD.right);
  const plotH = Math.max(0, h - PAD.top - PAD.bottom);
  const priceH = plotH * (1 - VOLUME_SHARE);
  const slot = candles.length ? Math.min(plotW / candles.length, 24) : 0;
  const body = Math.max(1, slot * 0.64);
  const x = (i: number) => PAD.left + plotW - (candles.length - i - 0.5) * slot;
  const y = (v: number) => (range ? PAD.top + priceH - ((v - range.min) / (range.max - range.min)) * priceH : 0);
  const maxVolume = Math.max(0, ...candles.map((k) => k.volume));
  const ticks = range ? [0, 0.25, 0.5, 0.75, 1].map((f) => range.min + (range.max - range.min) * f) : [];
  const shown = hover !== null ? candles[hover] : candles[candles.length - 1];
  const unitLabel = unit === 'usd' ? 'USD' : coin.pairedSymbol;
  const fmt = (v: number) => (unit === 'usd' ? `$${axisPrice(v)}` : axisPrice(v));

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    if (!candles.length || slot === 0) return;
    const b = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const fromRight = PAD.left + plotW - (e.clientX - b.left);
    const i = candles.length - 1 - Math.floor(fromRight / slot);
    setHover(i >= 0 && i < candles.length ? i : null);
  };

  return (
    <div className="flex flex-col gap-2" data-testid="coin-chart">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segment label="Candle width" value={interval} options={INTERVALS} onChange={setCandleWidth} />
        <div className="flex items-center gap-3">
          {shown ? (
            <span className="font-mono text-caption text-mute tabular max-sm:hidden" data-testid="coin-chart-ohlc">
              O {fmt(shown.o)} H {fmt(shown.h)} L {fmt(shown.l)} C {fmt(shown.c)}
            </span>
          ) : null}
          {units.length > 1 ? <Segment label="Price in" value={unit} options={units.map((u) => ({ id: u, label: u === 'usd' ? 'USD' : coin.pairedSymbol }))} onChange={setUnit} /> : null}
        </div>
      </div>
      <div ref={box} className="relative aspect-video w-full overflow-hidden rounded-md border border-hairline bg-canvas-soft">
        {chart.isPending ? (
          <div className="absolute inset-0 animate-shimmer bg-canvas-sub" aria-busy="true" aria-label="Loading chart" />
        ) : chart.isError ? (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-mute">The chart did not load. It retries by itself.</div>
        ) : candles.length === 0 || !range ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-center" data-testid="coin-chart-empty">
            <span className="font-mono text-caption text-mute">NO TRADES YET</span>
            <p className="text-sm text-mute">The chart starts with the first trade of ${coin.symbol}.</p>
          </div>
        ) : w > 0 && h > 0 ? (
          <svg width={w} height={h} className="absolute inset-0" role="img" aria-label={`Price of ${coin.symbol} in ${unitLabel}, ${candles.length} candles of ${interval}`} data-testid="coin-chart-svg">
            {ticks.map((v, i) => (
              <g key={i}>
                <line x1={PAD.left} x2={PAD.left + plotW} y1={y(v)} y2={y(v)} stroke="var(--hairline)" strokeDasharray="2 4" />
                <text x={w - PAD.right + 6} y={y(v) + 3} className="fill-mute font-mono text-[10px]">
                  {axisPrice(v)}
                </text>
              </g>
            ))}
            {candles.map((k, i) => {
              const up = k.c >= k.o;
              const color = up ? 'var(--positive)' : 'var(--negative)';
              const top = y(Math.max(k.o, k.c));
              const bottom = y(Math.min(k.o, k.c));
              const vh = maxVolume > 0 ? (k.volume / maxVolume) * plotH * VOLUME_SHARE * 0.9 : 0;
              return (
                <g key={k.t} data-testid="coin-candle" opacity={hover === null || hover === i ? 1 : 0.55}>
                  <rect x={x(i) - body / 2} y={PAD.top + plotH - vh} width={body} height={vh} fill={color} opacity={0.25} />
                  <line x1={x(i)} x2={x(i)} y1={y(k.h)} y2={y(k.l)} stroke={color} />
                  <rect x={x(i) - body / 2} y={top} width={body} height={Math.max(1, bottom - top)} fill={color} />
                </g>
              );
            })}
            {[0, Math.floor((candles.length - 1) / 2), candles.length - 1]
              .filter((i, n, all) => all.indexOf(i) === n)
              .map((i, n) => (
                <text key={i} x={x(i)} y={h - 6} textAnchor={candles.length === 1 ? 'middle' : n === 0 ? 'start' : n === 2 ? 'end' : 'middle'} className="fill-mute font-mono text-[10px]">
                  {candleLabel(candles[i]!.t, step)}
                </text>
              ))}
            {hover !== null && candles[hover] ? <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + plotH} stroke="var(--hairline-strong)" /> : null}
            <rect x={PAD.left} y={PAD.top} width={plotW} height={plotH} fill="transparent" onPointerMove={onMove} onPointerLeave={() => setHover(null)} />
          </svg>
        ) : null}
      </div>
      <p className="text-caption text-mute" data-testid="coin-chart-note">
        {shown ? `${candleLabel(shown.t, step)} UTC · ${num(shown.trades)} ${shown.trades === 1 ? 'trade' : 'trades'} · volume ${unit === 'usd' ? `$${num(shown.volume)}` : `${num(shown.volume)} ${coin.pairedSymbol}`}. ` : ''}
        {chart.data?.usdAt === 'now' && unit === 'usd' ? `Dollar prices use ${coin.pairedSymbol}’s price now.` : null}
        {chart.data && !chart.data.usdAt ? `Prices in ${coin.pairedSymbol}: it has no dollar price on Bootr.` : null}
      </p>
    </div>
  );
}
