/**
 * How a coin without an agent is shown: its figures in dollars where the pair has a dollar price (ETH, USDC) and in the
 * paired token otherwise, the split of its tax, and the pool key the trade panel swaps on. No React, no env.
 */
import { formatUnits, type Address } from 'viem';
import { num, price, usd } from '../format';
import { poolIdOf, type PoolKey } from '../swap/core';
import { COIN_SORTS, type Coin, type CoinListFilters, type CoinSort } from './types';

function big(v: string | null | undefined): bigint {
  try {
    return BigInt(v ?? '0');
  } catch {
    return 0n;
  }
}

/** Raw coin units (18 decimals) as whole coins, for arithmetic that tolerates a float. */
export function wholeCoins(raw: string | bigint | null | undefined): number {
  return Number(formatUnits(typeof raw === 'bigint' ? raw : big(raw), 18));
}

/** "$0.00042" on a priced pair, "0.00042 cbBTC" on any other. */
export function coinPriceLabel(c: Pick<Coin, 'pairedPriced' | 'priceUsd' | 'priceQuote' | 'pairedSymbol'>): string {
  return c.pairedPriced ? `$${price(c.priceUsd)}` : `${price(c.priceQuote)} ${c.pairedSymbol}`;
}

/** The supply outside the dead address, in whole coins: what a market cap counts. */
export function circulatingCoins(c: Pick<Coin, 'totalSupply' | 'deadBalance'>): number {
  const left = big(c.totalSupply) - big(c.deadBalance);
  return wholeCoins(left > 0n ? left : 0n);
}

/** One figure of a coin: the label above it and the text, in dollars or in the paired token. */
export type CoinFigure = { label: string; value: string; usd: number | null };

/** Market cap: the indexer's dollar figure on a priced pair, else the price in the paired token times the supply. */
export function coinMarketCap(c: Pick<Coin, 'pairedPriced' | 'marketCapUsd' | 'priceQuote' | 'pairedSymbol' | 'totalSupply' | 'deadBalance'>): CoinFigure {
  if (c.pairedPriced) return { label: 'Market cap', value: usd(c.marketCapUsd), usd: c.marketCapUsd };
  return { label: 'Market cap', value: `${num(c.priceQuote * circulatingCoins(c))} ${c.pairedSymbol}`, usd: null };
}

/** Volume: the last 24 hours in dollars on a priced pair; on any other, all of it in the paired token (the indexer keeps no 24 h figure there). */
export function coinVolume(c: Pick<Coin, 'pairedPriced' | 'volume24hUsd' | 'volumeTotalQuote' | 'pairedDecimals' | 'pairedSymbol'>): CoinFigure {
  if (c.pairedPriced) return { label: 'Volume 24h', value: usd(c.volume24hUsd), usd: c.volume24hUsd };
  return { label: 'Volume, all time', value: `${num(Number(formatUnits(big(c.volumeTotalQuote), c.pairedDecimals)))} ${c.pairedSymbol}`, usd: null };
}

/** The tax traders have paid so far: dollars on a priced pair, the paired token otherwise. */
export function coinFeesTotal(c: Pick<Coin, 'pairedPriced' | 'feesTotalUsd' | 'feesTotalQuote' | 'pairedDecimals' | 'pairedSymbol'>): CoinFigure {
  if (c.pairedPriced) return { label: 'Tax paid, all time', value: usd(c.feesTotalUsd), usd: c.feesTotalUsd };
  return { label: 'Tax paid, all time', value: `${num(Number(formatUnits(big(c.feesTotalQuote), c.pairedDecimals)))} ${c.pairedSymbol}`, usd: null };
}

export type CoinTaxPartKey = 'creator' | 'dividend' | 'burn' | 'platform' | 'protocol';
/** One destination of the tax: its share of the buy tax in bps, and of a buy's volume in percent. */
export type CoinTaxPart = { key: CoinTaxPartKey; label: string; bps: number; ofVolumePct: number };

const PART_LABEL: Record<CoinTaxPartKey, string> = { creator: 'Creator funds', dividend: 'Holder dividends', burn: 'Burn', platform: 'Platform', protocol: 'Protocol fee' };

/**
 * Where a coin's buy tax goes, from the indexer's split (bps of the tax, summing to 10000): creator funds (the creator's
 * own share and the other recipients' together), holder dividends, the burn, the platform's locked share and the
 * protocol fee. Parts of 0 are left out.
 */
export function coinTaxParts(c: Pick<Coin, 'buyTaxBps' | 'protocolBps' | 'platformBps' | 'creatorBps' | 'rewardsBps' | 'burnBps' | 'dividendBps'>): CoinTaxPart[] {
  const taxPct = c.buyTaxBps / 10_000;
  const parts: [CoinTaxPartKey, number][] = [
    ['creator', c.creatorBps + c.rewardsBps],
    ['dividend', c.dividendBps],
    ['burn', c.burnBps],
    ['platform', c.platformBps],
    ['protocol', c.protocolBps],
  ];
  return parts.filter(([, bps]) => bps > 0).map(([key, bps]) => ({ key, label: PART_LABEL[key], bps, ofVolumePct: (taxPct * bps) / 10_000 }));
}

/** "1.5%" or "1.5% buy · 3% sell". */
export function coinTaxLabel(c: Pick<Coin, 'buyTaxBps' | 'sellTaxBps'>): string {
  const p = (bps: number) => `${Math.round(bps / 100) / 100}%`;
  return c.buyTaxBps === c.sellTaxBps ? p(c.buyTaxBps) : `${p(c.buyTaxBps)} buy · ${p(c.sellTaxBps)} sell`;
}

/** A pool key that also says which side is the paired asset (`pairedCurrency` in lib/swap/core.ts reads it). */
export type CoinPoolKey = PoolKey & { paired: Address };

/**
 * The pool the trade panel swaps on, from what the indexer serves of the coin: the coin and its paired asset sorted by
 * address, fee 0, the pool's tick spacing and its hook. Null when that key does not hash to the coin's pool id: the id
 * commits to all five fields, so a mismatch gets no trade rather than a trade on another pool.
 */
export function coinPoolKey(c: Pick<Coin, 'id' | 'pairedToken' | 'tickSpacing' | 'hook' | 'poolId'>): CoinPoolKey | null {
  const coinFirst = BigInt(c.id) < BigInt(c.pairedToken);
  const key: CoinPoolKey = {
    currency0: coinFirst ? c.id : c.pairedToken,
    currency1: coinFirst ? c.pairedToken : c.id,
    fee: 0,
    tickSpacing: c.tickSpacing,
    hooks: c.hook,
    paired: c.pairedToken,
  };
  return poolIdOf(key).toLowerCase() === c.poolId.toLowerCase() ? key : null;
}

/** The query string of `GET /coins/list` for a page of the list. */
export function coinListQuery(filters: CoinListFilters, after: string | null, limit: number): string {
  const q = new URLSearchParams({ limit: String(limit) });
  if (filters.sort && filters.sort !== 'bumped') q.set('sort', filters.sort);
  if (filters.privacy !== undefined) q.set('privacy', String(filters.privacy));
  if (filters.creator) q.set('creator', filters.creator.toLowerCase());
  if (after) q.set('after', after);
  return q.toString();
}

/** The list's state as the address carries it: `/?tab=plain&privacy=1&sort=mcap`. */
export function parseCoinListFilters(params: { get(name: string): string | null }): CoinListFilters {
  const sort = params.get('sort');
  return {
    ...(COIN_SORTS.some((s) => s.id === sort) && sort !== 'bumped' ? { sort: sort as CoinSort } : {}),
    ...(params.get('privacy') === '1' ? { privacy: true } : {}),
  };
}

export function coinListHref(filters: CoinListFilters): string {
  const q = new URLSearchParams({ tab: 'plain' });
  if (filters.privacy) q.set('privacy', '1');
  if (filters.sort && filters.sort !== 'bumped') q.set('sort', filters.sort);
  return `/?${q}`;
}
