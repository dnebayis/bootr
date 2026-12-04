import type { Hono } from 'hono';
import { and, desc, eq, gte, ilike, inArray, lte, or, sql } from 'ponder';
import { db } from 'ponder:api';
import schema from 'ponder:schema';
import { isAddress, type Address } from 'viem';
import { TRENDING_WINDOW_HOURS, trendingScore } from '@bootr/shared/trending';

import { usd } from '../lib/price';
import { CHART_INTERVALS, CHART_MAX_CANDLES, COIN_BOARDS, coinBoardPeriod, coinTrendingWallets, composeCandles, composeCoinUsd, isCoinBoardId, parseChartInterval, tradesUsd, type CandleRow, type CoinPricing } from './coin-usd';
import { activityItem, composeCoinFees, composeCoinPrivacy, composeWalletCoins, parseActivityKind, parseCoinList, type CoinFilters, type CoinSort } from './coins';
import { BOARD_DEFAULT, BOARD_MAX, pageOf, parsePage, rankRows } from './lists';
import { pairPrices, type PairPrices } from './pair-prices';

/**
 * REST for coins without an agent and their privacy (docs/design/private-launches.md step 4). Every route here reads
 * the `coin*` and `privacy*` tables and nothing else, so no agent coin is in any of them; and no route of api/index.ts
 * reads these tables, so no coin without an agent is in any list that existed before. GraphQL has the same split by
 * construction: `coins`, `coinTrades`, `privacyActivitys` and the rest are fields of their own, next to `tokens`.
 */

const lc = (s: string) => s.toLowerCase();
const isAddr = (s: string | undefined): s is string => !!s && isAddress(s, { strict: false });
const nowS = () => Math.floor(Date.now() / 1000);

/** JSON-safe: bigint -> string. */
function j<T>(v: T): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
}

function coinConditions(f: CoinFilters) {
  return [
    ...(f.creator ? [eq(schema.coin.creator, f.creator as Address)] : []),
    ...(f.paired ? [eq(schema.coin.pairedToken, f.paired as Address)] : []),
    ...(f.privacy !== undefined ? [eq(schema.coin.privacy, f.privacy)] : []),
    ...(f.from !== undefined ? [gte(schema.coin.launchedAt, f.from)] : []),
    ...(f.to !== undefined ? [lte(schema.coin.launchedAt, f.to)] : []),
  ];
}

const DAY_S = 86_400;

/** The row's pair price in dollars from the price map, NULL when its pair has none. */
function pairUsdSql(prices: PairPrices) {
  const entries = [...prices].filter(([a]) => /^0x[0-9a-f]{40}$/.test(a));
  if (entries.length === 0) return sql`null::double precision`;
  return sql`(case lower(${schema.coin.pairedToken}) ${sql.join(
    entries.map(([a, p]) => sql`when ${a} then ${p.usd}::double precision`),
    sql` `,
  )} else null end)`;
}

/** Market cap in dollars: the indexer's column on ETH and USDC pairs; the pair-token price times the circulating supply times the pair price otherwise; NULL without one. */
function marketCapUsdSql(prices: PairPrices) {
  return sql<number | null>`(case when ${schema.coin.pairedPriced} then ${schema.coin.marketCapUsd} else ${schema.coin.priceQuote} * (greatest(${schema.coin.totalSupply} - ${schema.coin.deadBalance}, 0)::double precision / 1e18) * ${pairUsdSql(prices)} end)`;
}

/** 24 h volume in dollars: the indexer's column on ETH and USDC pairs; the last 24 hours of trades in the pair token times the pair price otherwise; NULL without one. */
function volume24hUsdSql(prices: PairPrices, now: number) {
  const quote = sql`(select coalesce(sum(t.amount_paired), 0) from ${schema.coinTrade} t where t.coin = ${schema.coin.id} and t.timestamp > ${now - DAY_S})`;
  return sql<number | null>`(case when ${schema.coin.pairedPriced} then ${schema.coin.volume24hUsd} else ${quote}::double precision / power(10, ${schema.coin.pairedDecimals}) * ${pairUsdSql(prices)} end)`;
}

/** A coin row with the two dollar figures the lists order by. */
function coinSelect(prices: PairPrices, now: number) {
  return { coin: schema.coin, marketCapUsd: marketCapUsdSql(prices), volume24hUsd: volume24hUsdSql(prices, now) };
}

/** The order of `/coins/list`. Dollar sorts compare dollars across every priced pair; a coin with no dollar figure comes last. */
function coinOrder(sort: CoinSort, prices: PairPrices, now: number) {
  switch (sort) {
    case 'bumped':
      return [desc(sql`coalesce(${schema.coin.lastTradeAt}, ${schema.coin.launchedAt})`), desc(schema.coin.launchedAt)];
    case 'launched':
      return [desc(schema.coin.launchedAt)];
    case 'mcap':
      return [sql`${marketCapUsdSql(prices)} desc nulls last`];
    case 'volume24h':
      return [sql`${volume24hUsdSql(prices, now)} desc nulls last`];
    case 'holders':
      return [desc(schema.coin.holders)];
  }
}

type CoinRow = typeof schema.coin.$inferSelect;

/** A coin as the routes answer it: the row and `usd` (`composeCoinUsd`). */
function withUsd(r: { coin: CoinRow; marketCapUsd: unknown; volume24hUsd: unknown }, prices: PairPrices) {
  return { ...r.coin, usd: composeCoinUsd(r.coin, prices.get(lc(r.coin.pairedToken)), r) };
}

const pricing = (c: Pick<CoinRow, 'pairedPriced' | 'pairedDecimals' | 'pairedToken'>, prices: PairPrices): CoinPricing => ({
  pairedPriced: c.pairedPriced,
  pairedDecimals: c.pairedDecimals,
  pairUsd: prices.get(lc(c.pairedToken))?.usd ?? null,
});

/** A read that is the same for everyone, kept for a few seconds (the trending window and the boards aggregate whole tables). */
const TTL_MS = 15_000;
const readCache = new Map<string, { at: number; value: Promise<unknown> }>();
function cached<T>(key: string, read: () => Promise<T>): Promise<T> {
  const hit = readCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value as Promise<T>;
  const value = read();
  readCache.set(key, { at: Date.now(), value });
  value.catch(() => readCache.delete(key));
  return value;
}

/** Test hook: forget the cached reads. */
export function resetCoinRouteCache() {
  readCache.clear();
}

/** When this path's figures were last refreshed (the snapshot, or the last event), null before the first coin. */
async function coinsIndexedAt(): Promise<number | null> {
  const [s] = await db.select({ at: schema.coinStats.updatedAt }).from(schema.coinStats).where(eq(schema.coinStats.id, 'global')).limit(1);
  return s?.at ?? null;
}

export function registerCoinRoutes(app: Hono) {
  /**
   * Coins without an agent, with filters and a sort: `creator`, `privacy` (`true` | `false`), `paired` (the paired
   * asset's address; native ETH is the zero address), `from` / `to` (launch time, unix s); `sort` = `bumped` (default:
   * last trade, else launch) | `launched` | `mcap` | `volume24h` | `holders`. Offset cursor in `after`, like
   * `/tokens/list`. `{items: coin rows, pageInfo: {endCursor, hasNextPage}, readAt}`.
   */
  app.get('/coins/list', async (c) => {
    const q = parseCoinList(c.req.query());
    if (typeof q === 'string') return c.json({ error: 'invalid_request', message: q }, 400);
    const conds = coinConditions(q.filters);
    const now = nowS();
    const { prices } = await pairPrices();
    const rows = await db
      .select(coinSelect(prices, now))
      .from(schema.coin)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(...coinOrder(q.sort, prices, now), desc(schema.coin.id))
      .limit(q.limit + 1)
      .offset(q.offset);
    const hasNextPage = rows.length > q.limit;
    return c.json(j({ items: rows.slice(0, q.limit).map((r) => withUsd(r, prices)), pageInfo: { endCursor: hasNextPage ? String(q.offset + q.limit) : null, hasNextPage }, readAt: now }));
  });

  /** The dollar price of every priced pair asset now (`@bootr/shared/pair-prices`), by lowercase address: `{prices, readAt}`. A pair that is not there has no price right now. */
  app.get('/coins/pair-prices', async (c) => {
    const { prices, readAt } = await pairPrices();
    return c.json({ prices: Object.fromEntries(prices), readAt });
  });

  /**
   * Coins without an agent by trending score, highest first, scored as `/tokens/trending` scores agent coins (recent
   * trades per wallet with caps, `@bootr/shared/trending`), with dollars from the sources of `usd`. Takes the filters
   * of `/coins/list`. A coin with no trade in the window is not listed. Each item is a coin with `usd` and
   * `trending: {score, volumeUsd, trades, traders}`.
   */
  app.get('/coins/trending', async (c) => {
    const query = c.req.query();
    const q = parseCoinList(query);
    if (typeof q === 'string') return c.json({ error: 'invalid_request', message: q }, 400);
    const { prices } = await pairPrices();
    const { readAt, scores } = await cached('trending', async () => {
      const readAt = nowS();
      const rows = await db
        .select({
          coin: schema.coinTrade.coin,
          valueUsd: sql<number>`coalesce(sum(${schema.coinTrade.valueUsd}), 0)`,
          amountPaired: sql<string>`coalesce(sum(${schema.coinTrade.amountPaired}), 0)`,
          trades: sql<number>`count(*)`,
        })
        .from(schema.coinTrade)
        .where(gte(schema.coinTrade.timestamp, readAt - TRENDING_WINDOW_HOURS * 3600))
        .groupBy(schema.coinTrade.coin, schema.coinTrade.trader);
      const ids = [...new Set(rows.map((r) => r.coin))] as Address[];
      const coins = ids.length
        ? await db
            .select({ id: schema.coin.id, pairedPriced: schema.coin.pairedPriced, pairedDecimals: schema.coin.pairedDecimals, pairedToken: schema.coin.pairedToken })
            .from(schema.coin)
            .where(inArray(schema.coin.id, ids))
        : [];
      const wallets = coinTrendingWallets(rows, new Map(coins.map((k) => [k.id as string, pricing(k, prices)])));
      const scores = new Map<string, { score: number; volumeUsd: number; trades: number; traders: number }>();
      for (const [coin, list] of wallets) {
        scores.set(coin, { score: trendingScore(list), volumeUsd: usd(list.reduce((s, w) => s + w.volumeUsd, 0)), trades: list.reduce((s, w) => s + w.trades, 0), traders: list.length });
      }
      return { readAt, scores };
    });
    const ids = [...scores.keys()] as Address[];
    const rows = ids.length ? await db.select(coinSelect(prices, readAt)).from(schema.coin).where(and(inArray(schema.coin.id, ids), ...coinConditions(q.filters))) : [];
    const ranked = rows
      .map((r) => ({ r, trending: scores.get(r.coin.id)! }))
      .sort((a, b) => b.trending.score - a.trending.score || b.trending.traders - a.trending.traders || a.r.coin.id.localeCompare(b.r.coin.id));
    const page = pageOf(ranked, q.offset, q.limit);
    return c.json(j({ items: page.items.map((x) => ({ ...withUsd(x.r, prices), trending: x.trending })), pageInfo: page.pageInfo, windowHours: TRENDING_WINDOW_HOURS, readAt }));
  });

  /** Coins without an agent by name, symbol, address or creator address (ILIKE), largest dollar market cap first, at most 20. Each with `usd`. */
  app.get('/coins/search', async (c) => {
    const q = (c.req.query('q') ?? '').trim().slice(0, 64);
    if (!q) return c.json({ items: [] });
    const like = `%${q.replace(/^\$/, '').replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const conds = [ilike(schema.coin.name, like), ilike(schema.coin.symbol, like)];
    if (/^0x[0-9a-fA-F]{1,40}$/.test(q)) conds.push(ilike(schema.coin.id, `${lc(q)}%`), ilike(schema.coin.creator, `${lc(q)}%`));
    const now = nowS();
    const { prices } = await pairPrices();
    const rows = await db
      .select(coinSelect(prices, now))
      .from(schema.coin)
      .where(or(...conds))
      .orderBy(sql`${marketCapUsdSql(prices)} desc nulls last`, desc(schema.coin.id))
      .limit(20);
    return c.json(j({ items: rows.map((r) => withUsd(r, prices)) }));
  });

  /**
   * The boards plain coins take part in, ranked like `/leaderboards/:board`: `volume` (24h, 7d, all; dollars from the
   * sources of `usd`, a pair without a price left out) and `holders` (now). `{board, period, periods, unit, readAt,
   * ranked, unknown, items: [{coin: {id, name, symbol, image, creator, launchedAt, pairedSymbol}, value, rank}]}`.
   */
  app.get('/coins/leaderboards/:board', async (c) => {
    const board = c.req.param('board');
    if (!isCoinBoardId(board)) return c.json({ error: 'not_found', message: `Boards: ${Object.keys(COIN_BOARDS).join(', ')}.` }, 404);
    const period = coinBoardPeriod(board, c.req.query('period'));
    if (!period) return c.json({ error: 'invalid_request', message: `period must be one of ${COIN_BOARDS[board].join(', ')}` }, 400);
    const limit = Math.min(BOARD_MAX, Math.max(1, Math.floor(Number(c.req.query('limit'))) || BOARD_DEFAULT));
    const { prices } = await pairPrices();
    const { readAt, rows } = await cached(`board:${board}:${period}`, async () => {
      const now = nowS();
      const coins = await db.select().from(schema.coin);
      const card = (k: CoinRow) => ({ id: k.id, name: k.name, symbol: k.symbol, image: k.image, creator: k.creator, launchedAt: k.launchedAt, pairedSymbol: k.pairedSymbol });
      if (board === 'holders') return { readAt: now, rows: coins.map((k) => ({ coin: card(k), value: k.holders as number | null })) };
      const value = (k: CoinRow, valueUsd: unknown, amountPaired: unknown) => {
        const p = pricing(k, prices);
        return !p.pairedPriced && p.pairUsd === null ? null : usd(tradesUsd(p, valueUsd, amountPaired));
      };
      if (period === 'all') return { readAt: now, rows: coins.map((k) => ({ coin: card(k), value: value(k, k.volumeTotalUsd, k.volumeTotalQuote) })) };
      const since = now - (period === '24h' ? DAY_S : 7 * DAY_S);
      const sums = await db
        .select({ coin: schema.coinTrade.coin, valueUsd: sql<number>`coalesce(sum(${schema.coinTrade.valueUsd}), 0)`, amountPaired: sql<string>`coalesce(sum(${schema.coinTrade.amountPaired}), 0)` })
        .from(schema.coinTrade)
        .where(gte(schema.coinTrade.timestamp, since))
        .groupBy(schema.coinTrade.coin);
      const byId = new Map(coins.map((k) => [k.id as string, k]));
      return {
        readAt: now,
        rows: sums.flatMap((s) => {
          const k = byId.get(s.coin);
          return k ? [{ coin: card(k), value: value(k, s.valueUsd, s.amountPaired) }] : [];
        }),
      };
    });
    const { items, ranked, unknown } = rankRows(rows, limit);
    return c.json(j({ board, period, periods: COIN_BOARDS[board], unit: board === 'volume' ? 'usd' : 'count', readAt, ranked, unknown, items }));
  });

  /** The coins without an agent an address holds a public balance of, largest dollar value first: `{items: [{coin (with usd), balance, valueUsd}]}`. */
  app.get('/coins/held/:owner', async (c) => {
    const owner = c.req.param('owner');
    if (!isAddr(owner)) return c.json({ error: 'invalid address' }, 400);
    const who = lc(owner) as Address;
    const balances = await db
      .select({ coin: schema.coinBalance.coin, amount: schema.coinBalance.amount })
      .from(schema.coinBalance)
      .where(and(eq(schema.coinBalance.holder, who), sql`${schema.coinBalance.amount} > 0`))
      .limit(500);
    if (balances.length === 0) return c.json({ items: [] });
    const now = nowS();
    const { prices } = await pairPrices();
    const rows = await db.select(coinSelect(prices, now)).from(schema.coin).where(inArray(schema.coin.id, balances.map((b) => b.coin)));
    const byId = new Map(rows.map((r) => [r.coin.id as string, withUsd(r, prices)]));
    const items = balances
      .flatMap((b) => {
        const coin = byId.get(b.coin);
        if (!coin) return [];
        const priceUsd = coin.usd.priceUsd;
        return [{ coin, balance: b.amount, valueUsd: priceUsd === null ? null : usd((Number(b.amount) / 1e18) * priceUsd) }];
      })
      .sort((x, y) => (y.valueUsd ?? -1) - (x.valueUsd ?? -1) || (x.coin.id < y.coin.id ? -1 : 1));
    return c.json(j({ items }));
  });

  /**
   * A coin's price chart from its trades: candles of `interval` (`5m` | `15m` (default) | `1h` | `4h` | `1d`), oldest
   * first, at most the last 500, each with open, high, low and close in the pair token, the same in dollars (`usdAt`:
   * `trade` for ETH and USDC pairs, each trade's own dollar price; `now` for a feed-priced pair, at the pair's price now;
   * null without a price), volume and trade count. A coin with no trade answers an empty list. 404 for an address that
   * is not a coin of this path.
   */
  app.get('/coin/:id/chart', async (c) => {
    const id = c.req.param('id');
    if (!isAddr(id)) return c.json({ error: 'invalid coin address' }, 400);
    const interval = parseChartInterval(c.req.query('interval'));
    if (!Object.hasOwn(CHART_INTERVALS, interval)) return c.json({ error: 'invalid_request', message: interval }, 400);
    const step = CHART_INTERVALS[interval as keyof typeof CHART_INTERVALS];
    const coin = lc(id) as Address;
    const [row] = await db
      .select({ pairedPriced: schema.coin.pairedPriced, pairedDecimals: schema.coin.pairedDecimals, pairedToken: schema.coin.pairedToken, pairedSymbol: schema.coin.pairedSymbol })
      .from(schema.coin)
      .where(eq(schema.coin.id, coin))
      .limit(1);
    if (!row) return c.json({ error: 'not_found' }, 404);
    const t = schema.coinTrade;
    const first = (col: unknown) => sql`(array_agg(${col} order by ${t.blockNumber}, ${t.logIndex}))[1]`;
    const last = (col: unknown) => sql`(array_agg(${col} order by ${t.blockNumber} desc, ${t.logIndex} desc))[1]`;
    const rows = await db
      .select({
        t: sql`(floor(${t.timestamp}::double precision / ${step}) * ${step})::bigint`,
        o: first(t.priceQuote),
        h: sql`max(${t.priceQuote})`,
        l: sql`min(${t.priceQuote})`,
        c: last(t.priceQuote),
        oUsd: first(t.priceUsd),
        hUsd: sql`max(${t.priceUsd})`,
        lUsd: sql`min(${t.priceUsd})`,
        cUsd: last(t.priceUsd),
        volumeQuote: sql`coalesce(sum(${t.amountPaired}), 0)`,
        volumeUsd: sql`coalesce(sum(${t.valueUsd}), 0)`,
        trades: sql`count(*)`,
      })
      .from(t)
      .where(eq(t.coin, coin))
      .groupBy(sql`1`)
      .orderBy(sql`1 desc`)
      .limit(CHART_MAX_CANDLES);
    const pair = row.pairedPriced ? null : ((await pairPrices()).prices.get(lc(row.pairedToken)) ?? null);
    const { candles, usdAt } = composeCandles(rows as CandleRow[], row, pair?.usd ?? null);
    return c.json(j({ coin, interval, pairedSymbol: row.pairedSymbol, pairUsd: pair?.usd ?? null, usdAt, candles, readAt: nowS() }));
  });

  /**
   * One coin's page: `coin` (the row), `privacy` (`composeCoinPrivacy`: whether it has a private version, the wrapper,
   * when it was switched on and whether at launch, the wrapped total and the vault's balance), `feeSlots` (in slot
   * order), `fees` (`composeCoinFees`: credited and claimed per kind, and what reached the protocol's recipient),
   * `trades` (the last 20, newest first), `readAt`, `indexedAt`. 404 for an address that is not a coin of this path,
   * an agent coin included.
   */
  app.get('/coin/:id', async (c) => {
    const id = c.req.param('id');
    if (!isAddr(id)) return c.json({ error: 'invalid coin address' }, 400);
    const coin = lc(id) as Address;
    const now = nowS();
    const { prices } = await pairPrices();
    const [read] = await db.select(coinSelect(prices, now)).from(schema.coin).where(eq(schema.coin.id, coin)).limit(1);
    if (!read) return c.json({ error: 'not_found' }, 404);
    const row = read.coin;
    const [slots, trades, credited, claimed, wrappers, vault, accounts, at] = await Promise.all([
      db.select().from(schema.coinFeeSlot).where(eq(schema.coinFeeSlot.coin, coin)),
      db.select().from(schema.coinTrade).where(eq(schema.coinTrade.coin, coin)).orderBy(desc(schema.coinTrade.blockNumber), desc(schema.coinTrade.logIndex)).limit(20),
      db
        .select({ kind: schema.coinFeeCredit.kind, usd: sql<number>`coalesce(sum(${schema.coinFeeCredit.amountUsd}), 0)` })
        .from(schema.coinFeeCredit)
        .where(eq(schema.coinFeeCredit.coin, coin))
        .groupBy(schema.coinFeeCredit.kind),
      db
        .select({ kind: schema.coinFeeClaim.kind, usd: sql<number>`coalesce(sum(${schema.coinFeeClaim.amountUsd}), 0)` })
        .from(schema.coinFeeClaim)
        .where(eq(schema.coinFeeClaim.coin, coin))
        .groupBy(schema.coinFeeClaim.kind),
      row.privacyWrapper ? db.select().from(schema.privacyWrapper).where(eq(schema.privacyWrapper.id, row.privacyWrapper)).limit(1) : [],
      row.privacyVault ? db.select({ amount: schema.coinBalance.amount }).from(schema.coinBalance).where(eq(schema.coinBalance.id, `${coin}-${row.privacyVault}`)).limit(1) : [],
      row.privacy ? db.select({ n: sql<number>`count(*)` }).from(schema.privacyAccount).where(eq(schema.privacyAccount.coin, coin)) : [],
      coinsIndexedAt(),
    ]);
    return c.json(
      j({
        coin: withUsd(read, prices),
        privacy: composeCoinPrivacy(row, wrappers[0] ?? null, row.privacyVault ? (vault[0]?.amount ?? 0n) : null, Number(accounts[0]?.n ?? 0)),
        feeSlots: [...slots].sort((x, y) => x.slot - y.slot),
        fees: composeCoinFees(
          credited.map((r) => ({ kind: r.kind, usd: Number(r.usd) })),
          claimed.map((r) => ({ kind: r.kind, usd: Number(r.usd) })),
        ),
        trades,
        readAt: now,
        indexedAt: at,
      }),
    );
  });

  /**
   * A coin's wrapper activity, newest first: wraps and unwraps with their amounts, private sends with sender and
   * receiver and no amount (`amountPublic` false). `kind` = `wrap` | `unwrap` | `transfer` narrows it; offset cursor in
   * `after`. `{coin, privacy: boolean, items, pageInfo, readAt}`; a coin without privacy answers an empty list.
   */
  app.get('/coin/:id/privacy', async (c) => {
    const id = c.req.param('id');
    if (!isAddr(id)) return c.json({ error: 'invalid coin address' }, 400);
    const parsed = parseActivityKind(c.req.query('kind'));
    if (typeof parsed === 'string') return c.json({ error: 'invalid_request', message: parsed }, 400);
    const { kind } = parsed;
    const coin = lc(id) as Address;
    const [row] = await db.select({ privacy: schema.coin.privacy }).from(schema.coin).where(eq(schema.coin.id, coin)).limit(1);
    if (!row) return c.json({ error: 'not_found' }, 404);
    const { limit, offset } = parsePage(c.req.query());
    const rows = await db
      .select()
      .from(schema.privacyActivity)
      .where(and(eq(schema.privacyActivity.coin, coin), ...(kind ? [eq(schema.privacyActivity.kind, kind)] : [])))
      .orderBy(desc(schema.privacyActivity.blockNumber), desc(schema.privacyActivity.logIndex))
      .limit(limit + 1)
      .offset(offset);
    const hasNextPage = rows.length > limit;
    return c.json(j({ coin, privacy: row.privacy, items: rows.slice(0, limit).map((r) => activityItem(r)), pageInfo: { endCursor: hasNextPage ? String(offset + limit) : null, hasNextPage }, readAt: nowS() }));
  });

  /**
   * The wallet page of an address, from public data alone: `coins` (`composeWalletCoins`: every coin with privacy the
   * address wrapped, unwrapped, or sent or received privately, each with the coin's card, the address's public coin
   * balance and its record) and `history` (its rows of every wrapper's activity, newest first, each with `role`: what
   * the row was for this address; `kind` narrows it, offset cursor in `after`). Private balances and the amounts of
   * private sends are not public and are not here. An address with no record answers empty lists, not 404.
   */
  app.get('/wallet/:address/privacy', async (c) => {
    const address = c.req.param('address');
    if (!isAddr(address)) return c.json({ error: 'invalid address' }, 400);
    const parsed = parseActivityKind(c.req.query('kind'));
    if (typeof parsed === 'string') return c.json({ error: 'invalid_request', message: parsed }, 400);
    const { kind } = parsed;
    const who = lc(address) as Address;
    const { limit, offset } = parsePage(c.req.query());
    const [accounts, history] = await Promise.all([
      db.select().from(schema.privacyAccount).where(eq(schema.privacyAccount.account, who)).limit(500),
      db
        .select()
        .from(schema.privacyActivity)
        .where(and(or(eq(schema.privacyActivity.account, who), eq(schema.privacyActivity.counterparty, who)), ...(kind ? [eq(schema.privacyActivity.kind, kind)] : [])))
        .orderBy(desc(schema.privacyActivity.blockNumber), desc(schema.privacyActivity.logIndex))
        .limit(limit + 1)
        .offset(offset),
    ]);
    const ids = accounts.map((a) => a.coin);
    const [coins, balances] = ids.length
      ? await Promise.all([
          db
            .select({
              id: schema.coin.id,
              name: schema.coin.name,
              symbol: schema.coin.symbol,
              image: schema.coin.image,
              priceUsd: schema.coin.priceUsd,
              pairedSymbol: schema.coin.pairedSymbol,
              privacyWrapper: schema.coin.privacyWrapper,
              privacyVault: schema.coin.privacyVault,
            })
            .from(schema.coin)
            .where(inArray(schema.coin.id, ids)),
          db
            .select({ coin: schema.coinBalance.coin, amount: schema.coinBalance.amount })
            .from(schema.coinBalance)
            .where(and(eq(schema.coinBalance.holder, who), inArray(schema.coinBalance.coin, ids))),
        ])
      : [[], []];
    const hasNextPage = history.length > limit;
    return c.json(
      j({
        address: who,
        readAt: nowS(),
        coins: composeWalletCoins(accounts, coins, new Map(balances.map((b) => [b.coin as string, b.amount]))),
        history: { items: history.slice(0, limit).map((r) => activityItem(r, who)), pageInfo: { endCursor: hasNextPage ? String(offset + limit) : null, hasNextPage } },
      }),
    );
  });
}
