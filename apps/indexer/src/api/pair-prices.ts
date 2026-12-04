/**
 * Dollar prices of the pair assets of coins without an agent, from the sources in `@bootr/shared/pair-prices` (Chainlink
 * feeds on Base, USDC at one dollar). Read live with one multicall and kept for a minute; an answer the staleness rule
 * refuses, a failed read or another chain gives no price for that pair, never a guessed one. API code: no table, no new
 * DATABASE_SCHEMA. Only the plain-coin routes (api/coin-routes.ts) read it.
 */
import { PAIR_PRICE_SOURCES, usdFromRound, type FeedRound, type PairPriceSource } from '@bootr/shared/pair-prices';

import { ChainlinkAggregatorAbi } from '../../abis/ChainlinkAggregator';
import { MULTICALL3_ADDRESS } from '../../abis/Multicall3';
import { safeMessage } from '../../rpc-budget';
import { indexerEnv } from '../lib/env';
import { rpcClient } from '../lib/rpc';

/** One pair asset's dollar price: `updatedAt` is the feed's round time (null for a fixed price). */
export type PairPrice = { usd: number; updatedAt: number | null; source: string };
/** Priced pair assets by lowercase address. A pair that is not here has no dollar price right now. */
export type PairPrices = ReadonlyMap<string, PairPrice>;

type ChainlinkSource = Extract<PairPriceSource, { kind: 'chainlink' }>;
export type FeedResult = { status: 'success'; result: unknown } | { status: 'failure'; error?: unknown };

/** The feeds to read, in a fixed order: the order of `PAIR_PRICE_SOURCES`. */
export const FEED_SOURCES: readonly (readonly [string, ChainlinkSource])[] = Object.entries(PAIR_PRICE_SOURCES).flatMap(([address, s]) =>
  s.kind === 'chainlink' ? [[address.toLowerCase(), s] as const] : [],
);

/**
 * The price map from the feed answers (`results[i]` answers `FEED_SOURCES[i]`) and the fixed prices. On a chain other
 * than Base mainnet the feeds do not exist, so only the fixed prices are given.
 */
export function composePairPrices(results: readonly FeedResult[] | null, nowSec: number): Map<string, PairPrice> {
  const out = new Map<string, PairPrice>();
  for (const [address, s] of Object.entries(PAIR_PRICE_SOURCES)) {
    if (s.kind === 'fixed') out.set(address.toLowerCase(), { usd: s.usd, updatedAt: null, source: s.description });
  }
  if (!results) return out;
  FEED_SOURCES.forEach(([address, s], i) => {
    const r = results[i];
    if (r?.status !== 'success' || !Array.isArray(r.result)) return;
    const round = r.result as unknown as FeedRound;
    const price = usdFromRound(s, round, nowSec);
    if (price !== null) out.set(address, { usd: price, updatedAt: Number(round[3]), source: s.description });
  });
  return out;
}

const TTL_MS = 60_000;
let cache: { at: number; value: Promise<{ prices: Map<string, PairPrice>; readAt: number }> } | null = null;

/** A failed multicall is kept this long only, so the next requests soon try again. */
const FAILED_TTL_MS = 5_000;

async function readNow(): Promise<{ prices: Map<string, PairPrice>; readAt: number; failed: boolean }> {
  const readAt = Math.floor(Date.now() / 1000);
  if (indexerEnv().chainId !== 8453) return { prices: composePairPrices(null, readAt), readAt, failed: false };
  try {
    const results = await rpcClient().multicall({
      contracts: FEED_SOURCES.map(([, s]) => ({ abi: ChainlinkAggregatorAbi, address: s.feed, functionName: 'latestRoundData' })) as never,
      multicallAddress: MULTICALL3_ADDRESS,
      allowFailure: true,
    });
    return { prices: composePairPrices(results as FeedResult[], readAt), readAt, failed: false };
  } catch (err) {
    console.warn(`[indexer] pair price feeds read failed: ${safeMessage(err)}`);
    return { prices: composePairPrices(null, readAt), readAt, failed: true };
  }
}

/** The pair prices, read at most once a minute (a failed read is kept for a few seconds only). */
export function pairPrices(): Promise<{ prices: Map<string, PairPrice>; readAt: number }> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
  const entry = { at: Date.now(), value: null as unknown as Promise<{ prices: Map<string, PairPrice>; readAt: number }> };
  entry.value = readNow().then(({ prices, readAt, failed }) => {
    if (failed) entry.at = Date.now() - TTL_MS + FAILED_TTL_MS;
    return { prices, readAt };
  });
  cache = entry;
  return entry.value;
}

/** Test hook: forget the cached read. */
export function resetPairPrices() {
  cache = null;
}
