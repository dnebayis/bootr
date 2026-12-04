import { describe, expect, it } from 'vitest';
import { PAIR_PRICE_SOURCES } from '@bootr/shared/pair-prices';
import { LAUNCH_PAIRS } from '@bootr/shared/launch-pairs';

import { composePairPrices, FEED_SOURCES, type FeedResult } from './pair-prices';

const NOW = 1_800_000_000;
const CBBTC = '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const round = (answer: bigint, updatedAt: number, roundId = 5n, answeredInRound = 5n): FeedResult => ({ status: 'success', result: [roundId, answer, 0n, BigInt(updatedAt), answeredInRound] });
const at = (address: string) => FEED_SOURCES.findIndex(([a]) => a === address);

describe('composePairPrices', () => {
  it('prices every feed that answered a fresh round, and USDC at one dollar', () => {
    const results = FEED_SOURCES.map(([, s]) => round(5n * 10n ** BigInt(s.decimals), NOW - 60));
    const prices = composePairPrices(results, NOW);
    expect(prices.size).toBe(Object.keys(PAIR_PRICE_SOURCES).length);
    expect(prices.get(CBBTC)).toEqual({ usd: 5, updatedAt: NOW - 60, source: 'cbBTC / USD' });
    expect(prices.get(USDC)).toEqual({ usd: 1, updatedAt: null, source: 'USDC at one dollar' });
  });

  it('gives no price for a stale, non-positive, older-round or failed answer, never a guessed one', () => {
    const results: FeedResult[] = FEED_SOURCES.map(() => ({ status: 'failure' }));
    const i = at(CBBTC);
    const max = FEED_SOURCES[i]![1].maxAgeSec;
    results[i] = round(4_800_000_000_000n, NOW - max - 1);
    expect(composePairPrices(results, NOW).has(CBBTC)).toBe(false);
    results[i] = round(4_800_000_000_000n, NOW - max);
    expect(composePairPrices(results, NOW).get(CBBTC)?.usd).toBe(48_000);
    results[i] = round(0n, NOW);
    expect(composePairPrices(results, NOW).has(CBBTC)).toBe(false);
    results[i] = round(-1n, NOW);
    expect(composePairPrices(results, NOW).has(CBBTC)).toBe(false);
    results[i] = round(4_800_000_000_000n, NOW, 7n, 6n);
    expect(composePairPrices(results, NOW).has(CBBTC)).toBe(false);
    results[i] = round(4_800_000_000_000n, 0);
    expect(composePairPrices(results, NOW).has(CBBTC)).toBe(false);
    // Without the feeds (another chain, a failed multicall) only the fixed price is left.
    expect([...composePairPrices(null, NOW).keys()]).toEqual([USDC]);
  });

  it('every source is a pair of the launch list', () => {
    const pairs = new Set(LAUNCH_PAIRS.map((p) => p.address.toLowerCase()));
    for (const address of Object.keys(PAIR_PRICE_SOURCES)) expect(pairs.has(address.toLowerCase()), address).toBe(true);
  });
});
