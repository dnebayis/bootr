import { describe, expect, it } from 'vitest';
import { PAIR_PRICE_SOURCES, isPricedPair, usdFromRound } from '@bootr/shared/pair-prices';
import { LAUNCH_PAIRS } from '@bootr/shared/launch-pairs';
import { axisPrice, candleLabel, chartUnits, drawnCandles, priceRange } from './chart';
import { mockCoins } from './mock';
import type { CoinChart } from './types';

const chart = (over: Partial<CoinChart> = {}): CoinChart => ({
  coin: '0x0000000000000000000000000000000000000001',
  interval: '1h',
  pairedSymbol: 'cbBTC',
  pairUsd: 50_000,
  usdAt: 'now',
  readAt: 1,
  candles: [
    { t: 3600, o: 1e-9, h: 1.2e-9, l: 0.9e-9, c: 1.1e-9, usd: { o: 5e-5, h: 6e-5, l: 4.5e-5, c: 5.5e-5 }, volumeQuote: '10000000', volumeUsd: 5000, trades: 2 },
    { t: 7200, o: 1.1e-9, h: 1.1e-9, l: 1e-9, c: 1e-9, usd: { o: 5.5e-5, h: 5.5e-5, l: 5e-5, c: 5e-5 }, volumeQuote: '5000000', volumeUsd: 2500, trades: 1 },
  ],
  ...over,
});

describe('the coin chart', () => {
  it('offers dollars only when the pair has a price, and draws either unit', () => {
    expect(chartUnits(chart())).toEqual(['usd', 'pair']);
    expect(chartUnits(chart({ usdAt: null }))).toEqual(['pair']);
    expect(chartUnits(undefined)).toEqual(['pair']);
    expect(drawnCandles(chart(), 'usd', 8)[0]).toEqual({ t: 3600, o: 5e-5, h: 6e-5, l: 4.5e-5, c: 5.5e-5, volume: 5000, trades: 2 });
    expect(drawnCandles(chart(), 'pair', 8)[1]).toEqual({ t: 7200, o: 1.1e-9, h: 1.1e-9, l: 1e-9, c: 1e-9, volume: 0.05, trades: 1 });
    // Without dollars a dollar request falls back to the pair token.
    expect(drawnCandles(chart({ usdAt: null }), 'usd', 8)[0]!.o).toBe(1e-9);
  });

  it('pads the price range and handles a flat series and no candle', () => {
    const r = priceRange(drawnCandles(chart(), 'pair', 8))!;
    expect(r.min).toBeLessThan(0.9e-9);
    expect(r.max).toBeGreaterThan(1.2e-9);
    const flat = priceRange([{ t: 1, o: 2, h: 2, l: 2, c: 2, volume: 0, trades: 1 }])!;
    expect(flat.max).toBeGreaterThan(flat.min);
    expect(priceRange([])).toBeNull();
  });

  it('labels tiny prices with three significant digits and times in UTC', () => {
    expect(axisPrice(0.000000001234)).toBe('0.00000000123');
    expect(axisPrice(48_259.9)).toBe('48,260');
    expect(axisPrice(0)).toBe('0');
    expect(candleLabel(1_800_000_000, 3600)).toBe('01-15 08:00');
    expect(candleLabel(1_800_000_000, 86_400)).toBe('01-15');
  });

  it('mock mode: candles in dollars on a feed-priced pair, in the pair token without a price, none for an unknown coin', () => {
    const all = mockCoins.list({}, null, 50).items;
    const sats = mockCoins.chart(all.find((c) => c.symbol === 'SATS')!.id, '1h')!;
    expect(sats.usdAt).toBe('now');
    expect(sats.candles.length).toBeGreaterThan(0);
    expect(sats.candles[0]!.usd!.o).toBeCloseTo(sats.candles[0]!.o * 50_000, 12);
    const nite = mockCoins.chart(all.find((c) => c.symbol === 'NITE')!.id, '1h')!;
    expect(nite.usdAt).toBeNull();
    expect(nite.candles[0]!.usd).toBeNull();
    expect(mockCoins.chart('0x0000000000000000000000000000000000000009', '1h')).toBeNull();
  });
});

describe('pair prices: the one list the picker and the price code read', () => {
  it('names pairs of the launch list only, ETH and USDC included', () => {
    const listed = new Set(LAUNCH_PAIRS.map((p) => p.address));
    for (const a of Object.keys(PAIR_PRICE_SOURCES)) expect(listed.has(a as `0x${string}`), a).toBe(true);
    expect(isPricedPair('0x0000000000000000000000000000000000000000')).toBe(true);
    expect(isPricedPair('0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913')).toBe(true);
    expect(isPricedPair('0x22aF33FE49fD1Fa80c7149773dDe5890D3c76F3b')).toBe(false);
  });

  it('follows the staleness rule: a fresh positive answer of the current round, nothing else', () => {
    const src = { kind: 'chainlink' as const, feed: '0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D' as const, description: 'cbBTC / USD', decimals: 8, maxAgeSec: 3600 };
    expect(usdFromRound(src, [2n, 4_825_992_265_757n, 0n, 1000n, 2n], 1000 + 3600)).toBeCloseTo(48_259.92265757, 8);
    expect(usdFromRound(src, [2n, 4_825_992_265_757n, 0n, 1000n, 2n], 1000 + 3601)).toBeNull();
    expect(usdFromRound(src, [2n, 0n, 0n, 1000n, 2n], 1000)).toBeNull();
    expect(usdFromRound(src, [3n, 1n, 0n, 1000n, 2n], 1000)).toBeNull();
    expect(usdFromRound(src, [2n, 1n, 0n, 0n, 2n], 0)).toBeNull();
  });
});
