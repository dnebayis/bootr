/**
 * Pure parts of the plain-coin routes that need dollars for every priced pair (api/coin-routes.ts): a coin's dollar
 * figures, the chart's candles, the trending wallets and the boards plain coins take part in. The pair prices come from
 * api/pair-prices.ts; the SQL lives in api/coin-routes.ts. API code: no new DATABASE_SCHEMA.
 */
import { usd } from '../lib/price';

/**
 * Where a coin's dollar figures come from: `indexer` for ETH and USDC pairs (the indexer's own columns, at each trade's
 * ETH price), `feed` for a pair priced by `@bootr/shared/pair-prices` (the pair-token figures times the pair's price now),
 * null when the pair has no dollar price (the figures stay in the pair token).
 */
export type CoinUsdSource = 'indexer' | 'feed';

export type CoinUsd = {
  source: CoinUsdSource | null;
  /** Dollars per whole pair token now; null without a price. */
  pairUsd: number | null;
  /** The feed's round time, null for a fixed price or none. */
  pairUsdAt: number | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  volumeTotalUsd: number | null;
  feesTotalUsd: number | null;
};

/** The coin columns a dollar figure is made from. */
export type CoinUsdInput = {
  pairedPriced: boolean;
  pairedDecimals: number;
  priceQuote: number;
  priceUsd: number;
  marketCapUsd: number;
  volume24hUsd: number;
  volumeTotalUsd: number;
  volumeTotalQuote: bigint;
  feesTotalUsd: number;
  feesTotalQuote: bigint;
};

const quoteUnits = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;
const whole = (v: string | bigint | number) => BigInt(String(v).split('.')[0]!);
const finite = (v: unknown) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * A coin's dollar figures. `marketCapUsd` and `volume24hUsd` are the values the route computed in SQL for its order (so
 * a page and its order agree to the last bit); the rest are made here. Without a pair price every figure is null: a
 * coin is never given a dollar value its pair does not have.
 */
export function composeCoinUsd(
  c: CoinUsdInput,
  pair: { usd: number; updatedAt: number | null } | null | undefined,
  computed: { marketCapUsd: unknown; volume24hUsd: unknown },
): CoinUsd {
  if (c.pairedPriced) {
    return {
      source: 'indexer',
      pairUsd: pair?.usd ?? null,
      pairUsdAt: pair?.updatedAt ?? null,
      priceUsd: c.priceUsd,
      marketCapUsd: c.marketCapUsd,
      volume24hUsd: c.volume24hUsd,
      volumeTotalUsd: c.volumeTotalUsd,
      feesTotalUsd: c.feesTotalUsd,
    };
  }
  if (!pair || !(pair.usd > 0)) {
    return { source: null, pairUsd: null, pairUsdAt: null, priceUsd: null, marketCapUsd: null, volume24hUsd: null, volumeTotalUsd: null, feesTotalUsd: null };
  }
  return {
    source: 'feed',
    pairUsd: pair.usd,
    pairUsdAt: pair.updatedAt,
    priceUsd: c.priceQuote * pair.usd,
    marketCapUsd: finite(computed.marketCapUsd),
    volume24hUsd: finite(computed.volume24hUsd),
    volumeTotalUsd: usd(quoteUnits(whole(c.volumeTotalQuote), c.pairedDecimals) * pair.usd),
    feesTotalUsd: usd(quoteUnits(whole(c.feesTotalQuote), c.pairedDecimals) * pair.usd),
  };
}

// ------------------------------------------------------------------ the chart

export const CHART_INTERVALS = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14_400, '1d': 86_400 } as const;
export type ChartInterval = keyof typeof CHART_INTERVALS;
/** Candles one answer carries at most: the most recent ones. */
export const CHART_MAX_CANDLES = 500;

/** `interval` of `/coin/:id/chart` (default 15m), or the reason it is refused. */
export function parseChartInterval(v: string | undefined): ChartInterval | string {
  if (v === undefined || v === '') return '15m';
  return Object.hasOwn(CHART_INTERVALS, v) ? (v as ChartInterval) : `interval must be one of ${Object.keys(CHART_INTERVALS).join(', ')}`;
}

/** One bucket of trades as SQL groups them: prices in the pair token and as the trades carried them in dollars. */
export type CandleRow = { t: unknown; o: unknown; h: unknown; l: unknown; c: unknown; oUsd: unknown; hUsd: unknown; lUsd: unknown; cUsd: unknown; volumeQuote: unknown; volumeUsd: unknown; trades: unknown };

export type Candle = {
  /** Bucket start, unix s. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** The same in dollars, null without a pair price. */
  usd: { o: number; h: number; l: number; c: number } | null;
  /** Volume in the pair token's base units, exact. */
  volumeQuote: string;
  volumeUsd: number | null;
  trades: number;
};

export type ChartUsdAt = 'trade' | 'now' | null;

/**
 * Candles oldest first. Dollars: ETH and USDC pairs use each trade's own dollar price (`usdAt` `trade`); a pair priced
 * by a feed has no dollar price at trade time, so its candles are the pair-token prices times the pair's price now
 * (`usdAt` `now`), which the chart says; a pair without a price gives no dollar candles (`usdAt` null).
 */
export function composeCandles(rows: readonly CandleRow[], c: { pairedPriced: boolean; pairedDecimals: number }, pairUsd: number | null): { candles: Candle[]; usdAt: ChartUsdAt } {
  const usdAt: ChartUsdAt = c.pairedPriced ? 'trade' : pairUsd && pairUsd > 0 ? 'now' : null;
  const n = (v: unknown) => Number(v);
  const candles = rows
    .map((r): Candle => {
      const volumeQuote = whole(r.volumeQuote as string).toString();
      const q = { o: n(r.o), h: n(r.h), l: n(r.l), c: n(r.c) };
      const dollars =
        usdAt === 'trade'
          ? { usd: { o: n(r.oUsd), h: n(r.hUsd), l: n(r.lUsd), c: n(r.cUsd) }, volumeUsd: usd(n(r.volumeUsd)) }
          : usdAt === 'now'
            ? { usd: { o: q.o * pairUsd!, h: q.h * pairUsd!, l: q.l * pairUsd!, c: q.c * pairUsd! }, volumeUsd: usd(quoteUnits(BigInt(volumeQuote), c.pairedDecimals) * pairUsd!) }
            : { usd: null, volumeUsd: null };
      return { t: n(r.t), ...q, ...dollars, volumeQuote, trades: n(r.trades) };
    })
    .sort((a, b) => a.t - b.t);
  return { candles, usdAt };
}

// ------------------------------------------------------------------ trending and boards

/** One (coin, wallet) row of the trending window: dollars where trades carried them, the pair token's base units always. */
export type CoinWalletRow = { coin: string; valueUsd: unknown; amountPaired: unknown; trades: unknown };
export type CoinPricing = { pairedPriced: boolean; pairedDecimals: number; pairUsd: number | null };

/** Dollar volume of a sum of trades: their own dollar values on ETH and USDC pairs, the pair-token amount at the pair's price now otherwise, 0 without a price. */
export function tradesUsd(c: CoinPricing, valueUsd: unknown, amountPaired: unknown): number {
  if (c.pairedPriced) return Number(valueUsd) || 0;
  if (!c.pairUsd) return 0;
  return quoteUnits(whole(amountPaired as string), c.pairedDecimals) * c.pairUsd;
}

/**
 * The trending wallets of each coin in dollars, scored the same way as agent coins (`@bootr/shared/trending`). A pair
 * without a price has its volume at zero; its wallets and trades still count.
 */
export function coinTrendingWallets(rows: readonly CoinWalletRow[], coins: ReadonlyMap<string, CoinPricing>): Map<string, { volumeUsd: number; trades: number }[]> {
  const out = new Map<string, { volumeUsd: number; trades: number }[]>();
  for (const r of rows) {
    const c = coins.get(r.coin);
    if (!c) continue;
    const wallet = { volumeUsd: tradesUsd(c, r.valueUsd, r.amountPaired), trades: Number(r.trades) };
    const list = out.get(r.coin);
    if (list) list.push(wallet);
    else out.set(r.coin, [wallet]);
  }
  return out;
}

/** The boards plain coins take part in, with their periods: volume and holders. The agent boards and the burn board have none. */
export const COIN_BOARDS = { volume: ['24h', '7d', 'all'], holders: ['now'] } as const;
export type CoinBoardId = keyof typeof COIN_BOARDS;
export const isCoinBoardId = (v: string): v is CoinBoardId => Object.hasOwn(COIN_BOARDS, v);
export function coinBoardPeriod(board: CoinBoardId, raw: string | undefined): string | null {
  const periods: readonly string[] = COIN_BOARDS[board];
  const p = raw || periods[0]!;
  return periods.includes(p) ? p : null;
}
