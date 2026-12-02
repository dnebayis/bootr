import type { Hono } from 'hono';
import { and, desc, eq, gte, inArray, lte, or, sql } from 'ponder';
import { db } from 'ponder:api';
import schema from 'ponder:schema';
import { isAddress, type Address } from 'viem';

import { activityItem, composeCoinFees, composeCoinPrivacy, composeWalletCoins, parseActivityKind, parseCoinList, type CoinFilters, type CoinSort } from './coins';
import { parsePage } from './lists';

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

const COIN_ORDER: Record<CoinSort, () => ReturnType<typeof desc>[]> = {
  bumped: () => [desc(sql`coalesce(${schema.coin.lastTradeAt}, ${schema.coin.launchedAt})`), desc(schema.coin.launchedAt)],
  launched: () => [desc(schema.coin.launchedAt)],
  mcap: () => [desc(schema.coin.marketCapUsd)],
  volume24h: () => [desc(schema.coin.volume24hUsd)],
  holders: () => [desc(schema.coin.holders)],
};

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
    const rows = await db
      .select()
      .from(schema.coin)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(...COIN_ORDER[q.sort](), desc(schema.coin.id))
      .limit(q.limit + 1)
      .offset(q.offset);
    const hasNextPage = rows.length > q.limit;
    return c.json(j({ items: rows.slice(0, q.limit), pageInfo: { endCursor: hasNextPage ? String(q.offset + q.limit) : null, hasNextPage }, readAt: nowS() }));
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
    const [row] = await db.select().from(schema.coin).where(eq(schema.coin.id, coin)).limit(1);
    if (!row) return c.json({ error: 'not_found' }, 404);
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
        coin: row,
        privacy: composeCoinPrivacy(row, wrappers[0] ?? null, row.privacyVault ? (vault[0]?.amount ?? 0n) : null, Number(accounts[0]?.n ?? 0)),
        feeSlots: [...slots].sort((x, y) => x.slot - y.slot),
        fees: composeCoinFees(
          credited.map((r) => ({ kind: r.kind, usd: Number(r.usd) })),
          claimed.map((r) => ({ kind: r.kind, usd: Number(r.usd) })),
        ),
        trades,
        readAt: nowS(),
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
