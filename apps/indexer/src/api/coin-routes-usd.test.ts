/**
 * The plain-coin routes with dollars for every priced pair, against a real Postgres (PGlite, test/coin-db.ts): the
 * dollar sorts of `/coins/list`, `/coins/trending`, `/coins/search`, `/coins/leaderboards/:board`, `/coins/held/:owner`
 * and `/coin/:id/chart`. The pair prices are a stand-in for api/pair-prices.ts (cbBTC at $50,000, ETH at $3,000; BNKR
 * has none), so what is checked is the SQL and the composition, not a chain read.
 */
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { coinRow } from '../../test/coin-fixtures';

const holder = vi.hoisted(() => ({ db: null as unknown as Record<string | symbol, unknown> }));
vi.mock('ponder:api', () => ({ db: new Proxy({}, { get: (_t, p) => holder.db[p] }) }));
vi.mock('ponder:schema', async () => {
  const s = await import('../../ponder.schema');
  return { ...s, default: s };
});

const CBBTC = '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf';
const NATIVE = '0x0000000000000000000000000000000000000000';
const BNKR = '0x22af33fe49fd1fa80c7149773dde5890d3c76f3b';
vi.mock('./pair-prices', () => ({
  pairPrices: async () => ({
    prices: new Map([
      [CBBTC, { usd: 50_000, updatedAt: 1, source: 'cbBTC / USD' }],
      [NATIVE, { usd: 3000, updatedAt: 1, source: 'ETH / USD' }],
    ]),
    readAt: 1,
  }),
}));

const hex = (byte: string, bytes = 20) => `0x${byte.repeat(bytes)}`;
const D = hex('d1');
const E = hex('e1');
const F = hex('f1');
const ME = hex('a1');
const YOU = hex('a2');
const tx = (n: number) => hex(n.toString(16).padStart(2, '0'), 32);

type Row = Record<string, unknown>;
type Body = { items: (Row & { usd: Row; trending?: Row; coin?: Row })[]; candles: (Row & { usd: Row | null })[]; usdAt: unknown; pairUsd: unknown; error: unknown; ranked: unknown; unknown: unknown; prices: Record<string, Row> };

let app: Hono;
let close: () => Promise<void>;
const get = async (path: string) => {
  const res = await app.request(path);
  return { status: res.status, body: (await res.json()) as Body };
};
const now = Math.floor(Date.now() / 1000);
/** The start of the 15-minute bucket a time falls in. */
const bucket15 = (t: number) => Math.floor(t / 900) * 900;
const T1 = bucket15(now - 3 * 3600) + 60;

beforeAll(async () => {
  const { coinDb } = await import('../../test/coin-db');
  const schema = await import('../../ponder.schema');
  const made = await coinDb();
  close = made.close;
  holder.db = made.db;
  const db = made.db as { insert: (t: unknown) => { values: (v: unknown) => Promise<unknown> } };
  const insert = (table: unknown, rows: unknown[]) => db.insert(table).values(rows);

  await insert(schema.coin, [
    // Paired with cbBTC: 1e-9 cbBTC a coin, 900M coins outside the dead address, so 0.9 cbBTC, $45,000.
    coinRow({ id: D, poolId: hex('d0', 32), name: 'Delta', symbol: 'DELTA', pairedToken: CBBTC, pairedSymbol: 'cbBTC', pairedDecimals: 8, pairedPriced: false, priceQuote: 1e-9, totalSupply: 10n ** 27n, deadBalance: 10n ** 26n, volumeTotalQuote: 60_000_000n, feesTotalQuote: 600_000n, launchedAt: 100, lastTradeAt: T1 + 120, holders: 4 }),
    // Paired with ETH: the indexer's own dollar columns.
    coinRow({ id: E, poolId: hex('e0', 32), name: 'Echo', symbol: 'ECHO', marketCapUsd: 30_000, volume24hUsd: 8000, volumeTotalUsd: 9000, priceUsd: 0.00003, launchedAt: 200, holders: 9 }),
    // Paired with BNKR: no dollar price, so no dollar figure at all.
    coinRow({ id: F, poolId: hex('f0', 32), name: 'Foxtrot', symbol: 'FOX', pairedToken: BNKR, pairedSymbol: 'BNKR', pairedDecimals: 18, pairedPriced: false, priceQuote: 5, launchedAt: 300, holders: 1 }),
  ]);
  const trade = (id: string, coin: string, trader: string, timestamp: number, logIndex: number, over: Record<string, unknown> = {}) => ({
    id,
    coin,
    trader,
    sender: hex('d0'),
    side: 'buy',
    amountToken: 10n ** 21n,
    amountPaired: 10_000_000n,
    priceQuote: 1e-9,
    priceUsd: 0,
    valueUsd: 0,
    feeQuote: 0n,
    feeToken: 0n,
    feeUsd: 0,
    timestamp,
    blockNumber: BigInt(timestamp),
    logIndex,
    txHash: tx(logIndex),
    ...over,
  });
  await insert(schema.coinTrade, [
    // Delta: two wallets in the last 24 h (0.06 cbBTC + 0.04 cbBTC = 0.1 cbBTC, $5,000), one trade two days ago.
    trade('d1', D, ME, T1, 1, { amountPaired: 6_000_000n, priceQuote: 1e-9 }),
    trade('d2', D, YOU, T1 + 120, 2, { amountPaired: 4_000_000n, priceQuote: 1.2e-9, side: 'sell' }),
    trade('d0', D, ME, now - 2 * 86_400, 3, { amountPaired: 50_000_000n, priceQuote: 0.8e-9 }),
    // Echo: one wallet, dollars as the trade carried them.
    trade('e1', E, ME, now - 600, 4, { valueUsd: 700, priceQuote: 1e-8, priceUsd: 0.00003 }),
    // Foxtrot: traded, but its pair has no price.
    trade('f1', F, YOU, now - 600, 5, { amountPaired: 10n ** 18n, priceQuote: 5 }),
  ]);
  await insert(schema.coinBalance, [
    { id: `${D}-${ME}`, coin: D, holder: ME, amount: 1000n * 10n ** 18n, updatedAt: 1 },
    { id: `${F}-${ME}`, coin: F, holder: ME, amount: 10n ** 18n, updatedAt: 1 },
    { id: `${E}-${ME}`, coin: E, holder: ME, amount: 0n, updatedAt: 1 },
  ]);

  const { registerCoinRoutes } = await import('./coin-routes');
  app = new Hono();
  registerCoinRoutes(app);
});

afterAll(async () => {
  await close?.();
});

const ids = (body: Body) => body.items.map((c) => c.id);

describe('dollars for every priced pair', () => {
  it('each coin carries its dollar figures: the indexer’s on an ETH pair, the feed’s on cbBTC, none without a price', async () => {
    const { body } = await get('/coins/list?sort=launched');
    const byId = Object.fromEntries(body.items.map((c) => [c.id, c.usd]));
    expect(byId[D]).toMatchObject({ source: 'feed', pairUsd: 50_000, volumeTotalUsd: 30_000, feesTotalUsd: 300 });
    expect(byId[D]!.marketCapUsd as number).toBeCloseTo(45_000, 6);
    expect(byId[D]!.priceUsd as number).toBeCloseTo(0.00005, 12);
    expect(byId[D]!.volume24hUsd as number).toBeCloseTo(5000, 6);
    expect(byId[E]).toMatchObject({ source: 'indexer', pairUsd: 3000, marketCapUsd: 30_000, volume24hUsd: 8000 });
    expect(byId[F]).toEqual({ source: null, pairUsd: null, pairUsdAt: null, priceUsd: null, marketCapUsd: null, volume24hUsd: null, volumeTotalUsd: null, feesTotalUsd: null });
  });

  it('sorts by dollars across pairs, a coin without a dollar figure last', async () => {
    expect(ids((await get('/coins/list?sort=mcap')).body)).toEqual([D, E, F]);
    expect(ids((await get('/coins/list?sort=volume24h')).body)).toEqual([E, D, F]);
    const page = await get('/coins/list?sort=mcap&limit=1&after=1');
    expect(ids(page.body)).toEqual([E]);
  });

  it('the coin page carries the same figures', async () => {
    const res = await app.request(`/coin/${D}`);
    const body = (await res.json()) as { coin: Row & { usd: Row } };
    expect(body.coin.usd).toMatchObject({ source: 'feed', pairUsd: 50_000 });
    expect(body.coin.usd.marketCapUsd as number).toBeCloseTo(45_000, 6);
  });

  it('serves the pair prices', async () => {
    const { body } = await get('/coins/pair-prices');
    expect(body.prices[CBBTC]).toMatchObject({ usd: 50_000 });
    expect(body.prices[BNKR]).toBeUndefined();
  });
});

describe('GET /coins/trending', () => {
  it('scores coins traded in the window, wallets counted, dollars from the pair price', async () => {
    const { status, body } = await get('/coins/trending');
    expect(status).toBe(200);
    expect(ids(body)).toEqual([D, E, F]);
    expect(body.items[0]!.trending).toMatchObject({ traders: 2, trades: 2 });
    expect(body.items[0]!.trending!.volumeUsd as number).toBeCloseTo(5000, 6);
    expect(body.items[1]!.trending).toMatchObject({ traders: 1, trades: 1, volumeUsd: 700 });
    // No price: its volume is zero, its wallet and trade still count.
    expect(body.items[2]!.trending).toMatchObject({ traders: 1, trades: 1, volumeUsd: 0 });
    expect(ids((await get(`/coins/trending?creator=${hex('99')}`)).body)).toEqual([]);
    expect((await get('/coins/trending?limit=1')).body.items).toHaveLength(1);
  });
});

describe('GET /coins/search', () => {
  it('finds by name, symbol or address, largest dollar market cap first', async () => {
    expect(ids((await get('/coins/search?q=o')).body)).toEqual([E, F]);
    expect(ids((await get('/coins/search?q=$delta')).body)).toEqual([D]);
    expect(ids((await get(`/coins/search?q=${D.slice(0, 8)}`)).body)).toEqual([D]);
    expect((await get('/coins/search?q=')).body.items).toEqual([]);
  });
});

describe('GET /coins/leaderboards/:board', () => {
  it('ranks volume in dollars and leaves out a coin whose pair has no price', async () => {
    const day = await get('/coins/leaderboards/volume?period=24h');
    expect(day.body.items.map((r) => [(r.coin as Row).id, r.rank])).toEqual([
      [D, 1],
      [E, 2],
    ]);
    expect(day.body.items[0]!.value as number).toBeCloseTo(5000, 4);
    expect(day.body.unknown).toBe(1);
    const all = await get('/coins/leaderboards/volume?period=all');
    expect(all.body.items.map((r) => [(r.coin as Row).id, r.value])).toEqual([
      [D, 30_000],
      [E, 9000],
    ]);
    expect((await get('/coins/leaderboards/holders')).body.items.map((r) => (r.coin as Row).id)).toEqual([E, D, F]);
    expect((await get('/coins/leaderboards/burned')).status).toBe(404);
    expect((await get('/coins/leaderboards/holders?period=24h')).status).toBe(400);
  });
});

describe('GET /coins/held/:owner', () => {
  it('lists the coins with a balance, dollar value where the pair has a price', async () => {
    const { body } = await get(`/coins/held/${ME}`);
    expect(body.items.map((h) => [(h.coin as Row).id, h.balance])).toEqual([
      [D, '1000000000000000000000'],
      [F, '1000000000000000000'],
    ]);
    expect(body.items[0]!.valueUsd as number).toBeCloseTo(0.05, 9);
    expect(body.items[1]!.valueUsd).toBeNull();
    expect((await get(`/coins/held/${hex('77')}`)).body.items).toEqual([]);
    expect((await get('/coins/held/me')).status).toBe(400);
  });
});

describe('GET /coin/:id/chart', () => {
  it('answers candles oldest first, in the pair token and in dollars at the pair price now', async () => {
    const { status, body } = await get(`/coin/${D}/chart?interval=15m`);
    expect(status).toBe(200);
    expect(body.usdAt).toBe('now');
    expect(body.pairUsd).toBe(50_000);
    expect(body.candles.map((k) => k.t)).toEqual([bucket15(now - 2 * 86_400), bucket15(T1)]);
    const last = body.candles[1]!;
    expect(last).toMatchObject({ o: 1e-9, h: 1.2e-9, l: 1e-9, c: 1.2e-9, volumeQuote: '10000000', trades: 2 });
    expect(last.usd!.c as number).toBeCloseTo(0.00006, 12);
    expect(last.volumeUsd as number).toBeCloseTo(5000, 6);
  });

  it('dollars as each trade carried them on an ETH pair, none without a price, nothing for a coin with no trade', async () => {
    expect((await get(`/coin/${E}/chart?interval=1h`)).body).toMatchObject({ usdAt: 'trade', candles: [{ usd: { o: 0.00003, c: 0.00003 }, volumeUsd: 700, trades: 1 }] });
    expect((await get(`/coin/${F}/chart`)).body).toMatchObject({ usdAt: null, candles: [{ usd: null, volumeUsd: null, o: 5 }] });
    expect((await get(`/coin/${hex('99')}/chart`)).status).toBe(404);
    expect((await get(`/coin/${D}/chart?interval=2m`)).status).toBe(400);
  });
});
