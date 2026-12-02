/**
 * The routes of coins without an agent against a real Postgres: an in-memory PGlite with this path's tables as
 * ponder.schema.ts defines them (test/coin-db.ts), rows written through the schema, and the routes called through Hono
 * as a client would. Only `ponder:api` (the database handle) and `ponder:schema` (Ponder's virtual module for the same
 * file) are stand-ins.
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

const hex = (byte: string, bytes = 20) => `0x${byte.repeat(bytes)}`;
const A = hex('aa');
const B = hex('bb');
const C = hex('cc');
const CREATOR = hex('c1');
const OTHER = hex('c2');
const WRAPPER = hex('e1');
const VAULT = hex('e2');
const FACTORY = hex('e3');
const ME = hex('a1');
const FRIEND = hex('b2');
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const tx = (n: number) => hex(n.toString(16).padStart(2, '0'), 32);

type Row = Record<string, unknown>;
/** The answers of the four routes, read loosely: each assertion says what it expects. */
type Body = {
  error: unknown;
  message: unknown;
  items: Row[];
  pageInfo: unknown;
  readAt: unknown;
  indexedAt: unknown;
  coin: Row;
  privacy: Row | boolean;
  feeSlots: Row[];
  fees: { byKind: Record<string, Row>; toProtocolUsd: unknown };
  trades: Row[];
  address: unknown;
  coins: (Row & { coin: Row })[];
  history: { items: Row[]; pageInfo: unknown };
};

let app: Hono;
let close: () => Promise<void>;
const get = async (path: string) => {
  const res = await app.request(path);
  return { status: res.status, body: (await res.json()) as Body };
};

beforeAll(async () => {
  const { coinDb } = await import('../../test/coin-db');
  const schema = await import('../../ponder.schema');
  const made = await coinDb();
  close = made.close;
  holder.db = made.db;
  const db = made.db as { insert: (t: unknown) => { values: (v: unknown) => Promise<unknown> } };
  const insert = (table: unknown, rows: unknown[]) => db.insert(table).values(rows);

  await insert(schema.coin, [
    coinRow({
      id: A,
      poolId: hex('a0', 32),
      name: 'Alpha',
      symbol: 'ALPHA',
      creator: CREATOR,
      pairedToken: USDC,
      pairedSymbol: 'USDC',
      pairedDecimals: 6,
      launchedAt: 100,
      lastTradeAt: 500,
      marketCapUsd: 5000,
      volume24hUsd: 300,
      holders: 12,
      priceUsd: 0.005,
      privacy: true,
      privacyWrapper: WRAPPER,
      privacyVault: VAULT,
      privacyEnabledAt: 100,
      privacyAtLaunch: true,
      privacyTx: tx(1),
      wrappedTotal: 700n,
      wraps: 2,
      unwraps: 1,
      privateTransfers: 1,
    }),
    coinRow({ id: B, poolId: hex('b0', 32), name: 'Beta', symbol: 'BETA', creator: OTHER, launchedAt: 200, marketCapUsd: 9000, volume24hUsd: 100, holders: 3 }),
    coinRow({ id: C, poolId: hex('c0', 32), name: 'Gamma', symbol: 'GAMMA', creator: CREATOR, launchedAt: 300, privacy: true, privacyWrapper: hex('e9'), privacyVault: VAULT, privacyEnabledAt: 400, privacyTx: tx(2) }),
  ]);
  await insert(schema.coinStats, [
    { id: 'global', coins: 3, privacyCoins: 2, trades: 2, volumeTotalUsd: 30, feesTotalUsd: 1, feesProtocolUsd: 0.05, feesPlatformUsd: 0, feesCreatorUsd: 0.3, feesBurnUsd: 0.03, feesDividendUsd: 0, feesClaimedUsd: 0.25, launchFeesWei: 0n, volume24hUsd: 400, fees24hUsd: 1, wraps: 2, unwraps: 1, ethPriceUsd: 3000, ethPriceBlock: 1n, updatedAt: 555 },
  ]);
  await insert(schema.coinFeeSlot, [
    { id: `${A}-1`, coin: A, slot: 1, recipient: CREATOR, admin: CREATOR, weightBps: 7000, bps: 6300, kind: 'creator' },
    { id: `${A}-0`, coin: A, slot: 0, recipient: hex('f1'), admin: hex('1a'), weightBps: 3000, bps: 2700, kind: 'platform' },
    { id: `${B}-0`, coin: B, slot: 0, recipient: hex('f1'), admin: hex('1a'), weightBps: 10_000, bps: 9000, kind: 'platform' },
  ]);
  const trade = (id: string, coin: string, blockNumber: bigint, logIndex: number) => ({ id, coin, trader: ME, sender: hex('d0'), side: 'buy', amountToken: 10n ** 21n, amountPaired: 5_000_000n, priceQuote: 0.005, priceUsd: 0.005, valueUsd: 5, feeQuote: 250_000n, feeToken: 0n, feeUsd: 0.25, timestamp: Number(blockNumber), blockNumber, logIndex, txHash: tx(logIndex) });
  await insert(schema.coinTrade, [trade('t1', A, 400n, 3), trade('t2', A, 500n, 1), trade('t3', A, 500n, 9), trade('t4', B, 600n, 1)]);
  const credit = (id: string, coin: string, kind: string, amountUsd: number) => ({ id, coin, poolId: hex('a0', 32), kind, slot: kind === 'creator' ? 1 : null, recipient: CREATOR, asset: USDC, amount: 1n, amountUsd, tradeId: 't1', timestamp: 400, blockNumber: 400n, logIndex: 1, txHash: tx(3) });
  await insert(schema.coinFeeCredit, [credit('c1', A, 'protocol', 0.05), credit('c2', A, 'creator', 0.2), credit('c3', A, 'creator', 0.1), credit('c4', A, 'burn', 0.03), credit('c5', B, 'protocol', 99)]);
  await insert(schema.coinFeeClaim, [{ id: 'k1', coin: A, recipient: CREATOR, destination: CREATOR, kind: 'creator', asset: USDC, amount: 250_000n, amountUsd: 0.25, timestamp: 450, blockNumber: 450n, logIndex: 2, txHash: tx(4) }]);
  await insert(schema.privacyWrapper, [{ id: WRAPPER, coin: A, vault: VAULT, wrapperFactory: FACTORY, created: true, atLaunch: true, enabledAt: 100, blockNumber: 100n, txHash: tx(1) }]);
  await insert(schema.coinBalance, [
    { id: `${A}-${VAULT}`, coin: A, holder: VAULT, amount: 750n, updatedAt: 500 },
    { id: `${A}-${ME}`, coin: A, holder: ME, amount: 7n, updatedAt: 500 },
    { id: `${B}-${ME}`, coin: B, holder: ME, amount: 99n, updatedAt: 500 },
  ]);
  const activity = (id: string, kind: string, account: string, counterparty: string, amount: bigint | null, blockNumber: bigint, over: Record<string, unknown> = {}) => ({ id, coin: A, wrapper: WRAPPER, kind, account, counterparty, amount, handle: kind === 'unwrap' ? null : hex('ab', 32), disclosed: null, txFrom: account, timestamp: Number(blockNumber), blockNumber, logIndex: 1, txHash: tx(Number(blockNumber % 200n)), ...over });
  await insert(schema.privacyActivity, [
    activity('p1', 'wrap', ME, ME, 1000n, 410n),
    activity('p2', 'transfer', ME, FRIEND, null, 420n),
    activity('p3', 'unwrap', ME, ME, 300n, 430n),
    activity('p4', 'wrap', FRIEND, hex('d0'), 50n, 440n),
    activity('p5', 'wrap', FRIEND, FRIEND, 1n, 441n, { coin: C, wrapper: hex('e9') }),
  ]);
  const account = (coin: string, who: string, over: Record<string, unknown>) => ({ id: `${coin}-${who}`, coin, account: who, wrappedIn: 0n, unwrappedOut: 0n, wraps: 0, unwraps: 0, transfersOut: 0, transfersIn: 0, firstAt: 410, lastAt: 430, ...over });
  await insert(schema.privacyAccount, [
    account(A, ME, { wrappedIn: 1000n, unwrappedOut: 300n, wraps: 1, unwraps: 1, transfersOut: 1 }),
    account(A, FRIEND, { wrappedIn: 50n, wraps: 1, transfersIn: 1, firstAt: 420, lastAt: 440 }),
    account(C, FRIEND, { wrappedIn: 1n, wraps: 1, firstAt: 441, lastAt: 441 }),
  ]);

  const { registerCoinRoutes } = await import('./coin-routes');
  app = new Hono();
  registerCoinRoutes(app);
});

afterAll(async () => {
  await close?.();
});

describe('GET /coins/list', () => {
  const ids = (body: Body) => body.items.map((c) => c.id);

  it('lists the coins in bump order: last trade, else launch', async () => {
    const { status, body } = await get('/coins/list');
    expect(status).toBe(200);
    expect(ids(body)).toEqual([A, C, B]);
    expect(body.pageInfo).toEqual({ endCursor: null, hasNextPage: false });
    expect(typeof body.readAt).toBe('number');
    // A whole coin row, with big integers as strings.
    expect(body.items[0]).toMatchObject({ id: A, symbol: 'ALPHA', creator: CREATOR, pairedSymbol: 'USDC', pairedPriced: true, privacy: true, privacyWrapper: WRAPPER, wrappedTotal: '700', totalSupply: '1000000000000000000000000000', marketCapUsd: 5000, buyTaxBps: 50_000 });
    expect(body.items[0]).not.toHaveProperty('kernel');
    expect(body.items[0]).not.toHaveProperty('agentId');
  });

  it('sorts and filters', async () => {
    expect(ids((await get('/coins/list?sort=mcap')).body)).toEqual([B, A, C]);
    expect(ids((await get('/coins/list?sort=launched')).body)).toEqual([C, B, A]);
    expect(ids((await get('/coins/list?sort=volume24h')).body)).toEqual([A, B, C]);
    expect(ids((await get('/coins/list?sort=holders')).body)).toEqual([A, B, C]);
    expect(ids((await get('/coins/list?privacy=true')).body)).toEqual([A, C]);
    expect(ids((await get('/coins/list?privacy=false')).body)).toEqual([B]);
    expect(ids((await get(`/coins/list?creator=${CREATOR.toUpperCase().replace('0X', '0x')}`)).body)).toEqual([A, C]);
    expect(ids((await get(`/coins/list?paired=${USDC}`)).body)).toEqual([A]);
    expect(ids((await get('/coins/list?from=150&to=250')).body)).toEqual([B]);
  });

  it('pages with an offset cursor and refuses a bad query', async () => {
    const first = await get('/coins/list?limit=2');
    expect(ids(first.body)).toEqual([A, C]);
    expect(first.body.pageInfo).toEqual({ endCursor: '2', hasNextPage: true });
    expect(ids((await get('/coins/list?limit=2&after=2')).body)).toEqual([B]);
    const bad = await get('/coins/list?sort=graduated');
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'invalid_request', message: 'sort must be one of bumped, launched, mcap, volume24h, holders' });
  });
});

describe('GET /coin/:id', () => {
  it('answers the coin, its privacy state with the wrapped total and the vault’s balance, its slots, fees and last trades', async () => {
    const { status, body } = await get(`/coin/${A.toUpperCase().replace('0X', '0x')}`);
    expect(status).toBe(200);
    expect(body.coin).toMatchObject({ id: A, name: 'Alpha', privacy: true });
    expect(body.privacy).toEqual({
      enabled: true,
      wrapper: WRAPPER,
      vault: VAULT,
      wrapperFactory: FACTORY,
      wrapperCreatedByLauncher: true,
      enabledAt: 100,
      atLaunch: true,
      tx: tx(1),
      wrappedTotal: '700',
      vaultBalance: '750',
      wraps: 2,
      unwraps: 1,
      privateTransfers: 1,
      accounts: 2,
    });
    expect(body.feeSlots.map((s) => [s.slot, s.kind, s.bps])).toEqual([
      [0, 'platform', 2700],
      [1, 'creator', 6300],
    ]);
    expect(body.fees.byKind.creator).toEqual({ creditedUsd: 0.3, claimedUsd: 0.25 });
    expect(body.fees.byKind.protocol).toEqual({ creditedUsd: 0.05, claimedUsd: 0 });
    expect(body.fees.byKind.burn).toEqual({ creditedUsd: 0.03, claimedUsd: 0 });
    expect(body.fees.byKind.platform).toEqual({ creditedUsd: 0, claimedUsd: 0 });
    expect(body.fees.toProtocolUsd).toBe(0.05);
    // Newest first by block and log; another coin's trade is not among them.
    expect(body.trades.map((t) => t.id)).toEqual(['t3', 't2', 't1']);
    expect(body.trades[0]).toMatchObject({ coin: A, side: 'buy', amountPaired: '5000000', feeQuote: '250000' });
    expect(body.indexedAt).toBe(555);
  });

  it('a coin without privacy says so', async () => {
    const { body } = await get(`/coin/${B}`);
    expect(body.privacy).toMatchObject({ enabled: false, wrapper: null, vaultBalance: null, wrappedTotal: '0', accounts: 0 });
    expect(body.feeSlots).toHaveLength(1);
    expect(body.trades.map((t) => t.id)).toEqual(['t4']);
  });

  it('a coin whose wrapper row or vault balance is not there yet still answers', async () => {
    const { body } = await get(`/coin/${C}`);
    expect(body.privacy).toMatchObject({ enabled: true, wrapper: hex('e9'), wrapperFactory: null, wrapperCreatedByLauncher: null, vaultBalance: '0', accounts: 1 });
  });

  it('404 for an address that is not a coin of this path, 400 for something that is not an address', async () => {
    expect((await get(`/coin/${hex('99')}`)).status).toBe(404);
    expect((await get('/coin/alpha')).status).toBe(400);
  });
});

describe('GET /coin/:id/privacy', () => {
  it('lists the wrapper’s activity newest first: amounts for wraps and unwraps, none for a private send', async () => {
    const { status, body } = await get(`/coin/${A}/privacy`);
    expect(status).toBe(200);
    expect(body.coin).toBe(A);
    expect(body.privacy).toBe(true);
    expect(body.items.map((r) => [r.id, r.kind, r.amount, r.amountPublic])).toEqual([
      ['p4', 'wrap', '50', true],
      ['p3', 'unwrap', '300', true],
      ['p2', 'transfer', null, false],
      ['p1', 'wrap', '1000', true],
    ]);
    expect(body.items[2]).toMatchObject({ account: ME, counterparty: FRIEND, disclosed: false });
    expect(body.items[0]).not.toHaveProperty('role');
  });

  it('narrows by kind, pages, and answers an empty list for a coin without privacy', async () => {
    expect((await get(`/coin/${A}/privacy?kind=wrap`)).body.items.map((r) => r.id)).toEqual(['p4', 'p1']);
    const page = await get(`/coin/${A}/privacy?limit=1&after=1`);
    expect(page.body.items.map((r) => r.id)).toEqual(['p3']);
    expect(page.body.pageInfo).toEqual({ endCursor: '2', hasNextPage: true });
    expect((await get(`/coin/${B}/privacy`)).body).toMatchObject({ privacy: false, items: [] });
    expect((await get(`/coin/${A}/privacy?kind=burn`)).status).toBe(400);
    expect((await get(`/coin/${hex('99')}/privacy`)).status).toBe(404);
  });
});

describe('GET /wallet/:address/privacy', () => {
  it('lists the coins with privacy the address has a public record with, and its history with what each row was for it', async () => {
    const { status, body } = await get(`/wallet/${ME}/privacy`);
    expect(status).toBe(200);
    expect(body.address).toBe(ME);
    expect(body.coins).toEqual([
      {
        coin: { id: A, name: 'Alpha', symbol: 'ALPHA', image: '', priceUsd: 0.005, pairedSymbol: 'USDC', privacyWrapper: WRAPPER, privacyVault: VAULT },
        balance: '7',
        wrappedIn: '1000',
        unwrappedOut: '300',
        wraps: 1,
        unwraps: 1,
        transfersOut: 1,
        transfersIn: 0,
        privateSends: true,
        firstAt: 410,
        lastAt: 430,
      },
    ]);
    expect(body.history.items.map((r) => [r.id, r.kind, r.role, r.amount])).toEqual([
      ['p3', 'unwrap', 'unwrapped', '300'],
      ['p2', 'transfer', 'sent', null],
      ['p1', 'wrap', 'wrapped', '1000'],
    ]);
    expect(body.history.pageInfo).toEqual({ endCursor: null, hasNextPage: false });
    // Nothing that would be a private balance.
    expect(JSON.stringify(body)).not.toMatch(/privateBalance|balanceOf/);
  });

  it('the receiver of a private send sees that it received, across coins, most recent coin first', async () => {
    const { body } = await get(`/wallet/${FRIEND}/privacy`);
    expect(body.coins.map((c) => [c.coin.id, c.balance, c.transfersIn])).toEqual([
      [C, '0', 0],
      [A, '0', 1],
    ]);
    expect(body.history.items.map((r) => [r.id, r.role])).toEqual([
      ['p5', 'wrapped'],
      ['p4', 'wrapped'],
      ['p2', 'received'],
    ]);
    expect((await get(`/wallet/${FRIEND}/privacy?kind=transfer`)).body.history.items.map((r) => r.id)).toEqual(['p2']);
    const page = await get(`/wallet/${FRIEND}/privacy?limit=2`);
    expect(page.body.history.pageInfo).toEqual({ endCursor: '2', hasNextPage: true });
  });

  it('the payer of someone else’s wrap is in the history as the payer, and has no record of its own', async () => {
    const { body } = await get(`/wallet/${hex('d0')}/privacy`);
    expect(body.coins).toEqual([]);
    expect(body.history.items.map((r) => [r.id, r.role])).toEqual([['p4', 'paid']]);
  });

  it('an address with no record answers empty lists, and a bad one 400', async () => {
    expect((await get(`/wallet/${hex('77')}/privacy`)).body).toMatchObject({ coins: [], history: { items: [] } });
    expect((await get('/wallet/me/privacy')).status).toBe(400);
    expect((await get(`/wallet/${ME}/privacy?kind=mint`)).status).toBe(400);
  });
});
