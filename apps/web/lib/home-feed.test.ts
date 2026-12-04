import { describe, expect, it } from 'vitest';
import { compareKeys, mergeOrder, mergePage, mergeSort, plainSourceOf, type FeedItem, type MergeCursor, type SourcePage } from './home-feed';
import type { Coin, CoinUsd } from './coins/types';
import type { Token } from './types';

const addr = (n: number, prefix: string) => `0x${prefix}${n.toString(16).padStart(40 - prefix.length, '0')}`;
const token = (n: number, over: Partial<Token> = {}): Token => ({ id: addr(n, 'a'), launchedAt: 1000 + n, lastTradeAt: null, marketCapUsd: 0, volume24hUsd: 0, holders: 0, ...over }) as Token;
const usd = (over: Partial<CoinUsd> = {}): CoinUsd => ({ source: 'feed', pairUsd: 50_000, pairUsdAt: 1, priceUsd: 1, marketCapUsd: 0, volume24hUsd: 0, volumeTotalUsd: 0, feesTotalUsd: 0, ...over });
const coin = (n: number, over: Partial<Coin> = {}): Coin => ({ id: addr(n, 'b'), launchedAt: 1000 + n, lastTradeAt: null, marketCapUsd: 0, volume24hUsd: 0, holders: 0, pairedPriced: false, priceUsd: 0, volumeTotalUsd: 0, feesTotalUsd: 0, usd: usd(), ...over }) as Coin;

/** A source paged with an offset cursor, as the indexer's routes page. */
function source<T>(all: T[]) {
  let calls = 0;
  const read = async (after: string | null, limit: number): Promise<SourcePage<T>> => {
    calls++;
    const offset = after ? Number(after) : 0;
    const hasNextPage = offset + limit < all.length;
    return { items: all.slice(offset, offset + limit), pageInfo: { endCursor: hasNextPage ? String(offset + limit) : null, hasNextPage } };
  };
  return { read, calls: () => calls };
}

async function readAll(agents: Token[], coins: Coin[], sort: Parameters<typeof mergeOrder>[0], size: number, sourceSize: number) {
  const a = source(agents);
  const p = source(coins);
  const pages: FeedItem[][] = [];
  let cursor: MergeCursor | null = null;
  for (let i = 0; i < 100; i++) {
    const { items, next } = await mergePage(cursor, (after) => a.read(after, sourceSize), (after) => p.read(after, sourceSize), mergeOrder(sort), size);
    pages.push(items);
    if (!next) break;
    cursor = next;
  }
  return pages;
}

/** A stable pseudo-random sequence, so a failure can be read again. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe('merging agent coins and plain coins', () => {
  it('interleaves two sorted sources by the key, page after page, every coin once', async () => {
    const agents = [token(1, { marketCapUsd: 900 }), token(2, { marketCapUsd: 500 }), token(3, { marketCapUsd: 100 })];
    const coins = [coin(1, { usd: usd({ marketCapUsd: 700 }) }), coin(2, { usd: usd({ marketCapUsd: 500 }) }), coin(3, { usd: usd({ marketCapUsd: null, priceUsd: null, source: null }) })];
    const pages = await readAll(agents, coins, 'mcap', 2, 2);
    expect(pages.map((p) => p.map((x) => `${x.kind}:${x.kind === 'agent' ? x.token.marketCapUsd : x.coin.usd?.marketCapUsd}`))).toEqual([
      ['agent:900', 'plain:700'],
      // Equal keys: the agent coin first.
      ['agent:500', 'plain:500'],
      // A plain coin without a dollar figure comes last, below an agent coin's smallest.
      ['agent:100', 'plain:null'],
    ]);
  });

  it('holds back a coin until the other source has shown what could come before it', async () => {
    // The agent source's first page ends at 50; the plain coin at 40 must wait for the agent coin at 45 on the next page.
    const agents = [token(1, { holders: 60 }), token(2, { holders: 50 }), token(3, { holders: 45 })];
    const coins = [coin(1, { holders: 40 })];
    const pages = await readAll(agents, coins, 'holders', 3, 2);
    expect(pages.flat().map((x) => (x.kind === 'agent' ? x.token.holders : x.coin.holders))).toEqual([60, 50, 45, 40]);
  });

  it('random lists of both kinds, any page size: the result is the sorted union, with no gap and no repeat', async () => {
    const random = rng(7);
    for (let round = 0; round < 40; round++) {
      const agents = Array.from({ length: Math.floor(random() * 30) }, (_, i) => token(i, { lastTradeAt: Math.floor(random() * 500), launchedAt: Math.floor(random() * 100) })).sort((x, y) => compareKeys(mergeOrder('bumped').agent(x), mergeOrder('bumped').agent(y)));
      const coins = Array.from({ length: Math.floor(random() * 30) }, (_, i) => coin(i, { lastTradeAt: random() < 0.3 ? null : Math.floor(random() * 500), launchedAt: Math.floor(random() * 100) })).sort((x, y) => compareKeys(mergeOrder('bumped').plain(x), mergeOrder('bumped').plain(y)));
      const pages = await readAll(agents, coins, 'bumped', 1 + Math.floor(random() * 10), 1 + Math.floor(random() * 10));
      const flat = pages.flat();
      expect(flat).toHaveLength(agents.length + coins.length);
      expect(new Set(flat.map((x) => x.id)).size).toBe(flat.length);
      const keys = flat.map((x) => (x.kind === 'agent' ? mergeOrder('bumped').agent(x.token) : mergeOrder('bumped').plain(x.coin)));
      for (let i = 1; i < keys.length; i++) expect(compareKeys(keys[i - 1]!, keys[i]!)).toBeLessThanOrEqual(0);
      // Every page is full except the last.
      for (const p of pages.slice(0, -1)) expect(p.length).toBe(pages[0]!.length);
    }
  });

  it('stops on an empty source and on an empty page that claims more', async () => {
    expect((await readAll([], [], 'bumped', 5, 5)).flat()).toEqual([]);
    const stuck = async (): Promise<SourcePage<Coin>> => ({ items: [], pageInfo: { endCursor: '0', hasNextPage: true } });
    const { items, next } = await mergePage(null, async () => ({ items: [token(1)], pageInfo: { endCursor: null, hasNextPage: false } }), stuck, mergeOrder('bumped'), 10);
    expect(items.map((x) => x.kind)).toEqual(['agent']);
    expect(next).toBeNull();
  });
});

describe('what each list compares', () => {
  it('dollars with dollars: a plain coin on cbBTC sorts by its dollar market cap, not by its cbBTC one', () => {
    const order = mergeOrder('mcap');
    // The indexer's own column is zero on a cbBTC pair; the usd block has the dollar figure.
    const onCbBtc = coin(1, { marketCapUsd: 0, usd: usd({ marketCapUsd: 46_000 }) });
    expect(compareKeys(order.plain(onCbBtc), order.agent(token(1, { marketCapUsd: 30_000 })))).toBe(-1);
    expect(order.plain(coin(2, { pairedPriced: true, marketCapUsd: 5000, usd: undefined }))).toEqual([5000]);
    expect(order.plain(coin(3, { usd: usd({ source: null, priceUsd: null, marketCapUsd: null }) }))).toEqual([-Infinity]);
    expect(mergeOrder('volume24h').plain(coin(4, { usd: usd({ volume24hUsd: 12 }) }))).toEqual([12]);
    expect(mergeOrder('trending').agent(token(1, { trending: { score: 3, traders: 2, trades: 4, volumeUsd: 1 } }))).toEqual([3, 2]);
  });

  it('which lists take plain coins, and with which query', () => {
    expect(mergeSort('newest', {})).toBe('bumped');
    expect(mergeSort('mcap', {})).toBe('mcap');
    expect(mergeSort('trending', { sort: 'holders' })).toBe('trending');
    expect(mergeSort('newest', { sort: 'holders' })).toBe('holders');
    expect(plainSourceOf('newest', {})).toEqual({ trending: false, filters: { sort: 'bumped' } });
    expect(plainSourceOf('trending', {})).toEqual({ trending: true, filters: {} });
    expect(plainSourceOf('mcap', { creator: '0xabc', from: '2026-12-01', to: '2026-12-02' })).toEqual({ trending: false, filters: { sort: 'mcap', creator: '0xabc', from: 1_796_083_200, to: 1_796_255_999 } });
    expect(plainSourceOf('newest', { agent: 'no' })).not.toBeNull();
    expect(plainSourceOf('newest', { agent: 'yes' })).toBeNull();
    expect(plainSourceOf('newest', { path: 'clanker' })).toBeNull();
    expect(plainSourceOf('graduated', {})).toBeNull();
    expect(plainSourceOf('active', {})).toBeNull();
  });
});
