/**
 * The routes of coins without an agent: query parsing and response shapes (api/coins.ts), and the rule of the design
 * note's step 4 as it applies to reads: a coin without an agent is in no list or endpoint that existed before, and
 * nothing an agent coin's reader gets has changed. (The write side of that rule is in src/coin.test.ts and
 * src/privacy.test.ts: this path's handlers write no table of the agent coins.)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import * as schema from '../../ponder.schema';
import { COIN_TABLES, TABLES } from '../../test/fake-ponder';
import { activityItem, composeCoinFees, composeCoinPrivacy, composeWalletCoins, parseActivityKind, parseCoinList, walletRole, type AccountRow, type ActivityRow, type WalletCoin } from './coins';

const addr = `0x${'Ab'.repeat(20)}`;
const ME = `0x${'a1'.repeat(20)}`;
const FRIEND = `0x${'b2'.repeat(20)}`;
const ROUTER = `0x${'c3'.repeat(20)}`;

describe('parseCoinList', () => {
  it('defaults to bump order and the first page', () => {
    expect(parseCoinList({})).toEqual({ filters: {}, sort: 'bumped', limit: 48, offset: 0 });
  });

  it('reads every filter, the sort and the page', () => {
    expect(parseCoinList({ creator: addr, paired: `0x${'0'.repeat(40)}`, privacy: 'true', from: '100', to: '200', sort: 'mcap', limit: '10', after: '20' })).toEqual({
      filters: { creator: addr.toLowerCase(), paired: `0x${'0'.repeat(40)}`, privacy: true, from: 100, to: 200 },
      sort: 'mcap',
      limit: 10,
      offset: 20,
    });
    expect(parseCoinList({ privacy: 'false' })).toMatchObject({ filters: { privacy: false } });
    expect(parseCoinList({ creator: '', paired: '', privacy: '', from: '', to: '', sort: '' })).toEqual({ filters: {}, sort: 'bumped', limit: 48, offset: 0 });
  });

  it.each([
    [{ creator: 'nope' }, 'creator'],
    [{ paired: 'ETH' }, 'paired'],
    [{ privacy: 'yes' }, 'privacy'],
    [{ from: 'yesterday' }, 'from'],
    [{ to: '-5' }, 'to'],
    [{ to: '9999999999' }, 'to'],
    [{ sort: 'graduated' }, 'sort'],
  ])('refuses %j', (q, name) => {
    expect(parseCoinList(q)).toContain(name);
  });

  it('reads the activity kind', () => {
    expect(parseActivityKind(undefined)).toEqual({});
    expect(parseActivityKind('')).toEqual({});
    expect(parseActivityKind('unwrap')).toEqual({ kind: 'unwrap' });
    expect(parseActivityKind('burn')).toBe('kind must be one of wrap, unwrap, transfer');
  });
});

describe('composeCoinPrivacy', () => {
  const off = { privacy: false, privacyWrapper: null, privacyVault: null, privacyEnabledAt: null, privacyAtLaunch: false, privacyTx: null, wrappedTotal: 0n, wraps: 0, unwraps: 0, privateTransfers: 0 };

  it('a coin without privacy says so and nothing else', () => {
    expect(composeCoinPrivacy(off, null, null, 0)).toEqual({
      enabled: false,
      wrapper: null,
      vault: null,
      wrapperFactory: null,
      wrapperCreatedByLauncher: null,
      enabledAt: null,
      atLaunch: null,
      tx: null,
      wrappedTotal: 0n,
      vaultBalance: null,
      wraps: 0,
      unwraps: 0,
      privateTransfers: 0,
      accounts: 0,
    });
  });

  it('a coin with privacy: the wrapper, when and how it was switched on, the wrapped total and the vault’s balance', () => {
    const on = { ...off, privacy: true, privacyWrapper: '0xw', privacyVault: '0xv', privacyEnabledAt: 1_796_130_000, privacyAtLaunch: true, privacyTx: '0xt', wrappedTotal: 700n, wraps: 3, unwraps: 1, privateTransfers: 4 };
    expect(composeCoinPrivacy(on, { wrapperFactory: '0xf', created: true }, 750n, 5)).toEqual({
      enabled: true,
      wrapper: '0xw',
      vault: '0xv',
      wrapperFactory: '0xf',
      wrapperCreatedByLauncher: true,
      enabledAt: 1_796_130_000,
      atLaunch: true,
      tx: '0xt',
      wrappedTotal: 700n,
      vaultBalance: 750n,
      wraps: 3,
      unwraps: 1,
      privateTransfers: 4,
      accounts: 5,
    });
    // Switched on later, on a wrapper someone else had created; the vault could not be read.
    expect(composeCoinPrivacy({ ...on, privacyAtLaunch: false, privacyVault: null }, { wrapperFactory: '0xf', created: false }, null, 0)).toMatchObject({ atLaunch: false, wrapperCreatedByLauncher: false, vault: null, vaultBalance: null });
  });
});

describe('composeCoinFees', () => {
  it('lists every kind, zeros included, and what reached the protocol’s recipient', () => {
    const fees = composeCoinFees(
      [
        { kind: 'protocol', usd: 0.05 },
        { kind: 'antiSnipe', usd: 14.554455 },
        { kind: 'dividendRedirected', usd: 0.09 },
        { kind: 'creator', usd: 0.225 },
        { kind: 'burn', usd: 0.135 },
        { kind: 'unknown-kind', usd: 9 },
      ],
      [{ kind: 'creator', usd: 0.2 }],
    );
    expect(Object.keys(fees.byKind)).toEqual(['platform', 'creator', 'recipient', 'burn', 'dividend', 'dividendRedirected', 'protocol', 'antiSnipe', 'integrator']);
    expect(fees.byKind.creator).toEqual({ creditedUsd: 0.225, claimedUsd: 0.2 });
    expect(fees.byKind.platform).toEqual({ creditedUsd: 0, claimedUsd: 0 });
    expect(fees.byKind.burn).toEqual({ creditedUsd: 0.135, claimedUsd: 0 });
    expect(fees.toProtocolUsd).toBe(14.694455);
  });
});

describe('wrapper activity as a wallet sees it', () => {
  const row = (over: Partial<ActivityRow>): ActivityRow => ({ kind: 'wrap', account: ME, counterparty: ME, amount: 5n, disclosed: null, ...over });

  it('names what each row was for the address', () => {
    expect(walletRole(row({}), ME)).toBe('wrapped');
    // A router wrapped for me: I received the private balance, the router paid the coins in.
    expect(walletRole(row({ counterparty: ROUTER }), ME)).toBe('wrapped');
    expect(walletRole(row({ counterparty: ROUTER }), ROUTER)).toBe('paid');
    expect(walletRole(row({ kind: 'unwrap' }), ME.toUpperCase().replace('0X', '0x'))).toBe('unwrapped');
    expect(walletRole(row({ kind: 'unwrap', counterparty: FRIEND }), FRIEND)).toBe('received');
    expect(walletRole(row({ kind: 'transfer', counterparty: FRIEND, amount: null }), ME)).toBe('sent');
    expect(walletRole(row({ kind: 'transfer', counterparty: FRIEND, amount: null }), FRIEND)).toBe('received');
    expect(walletRole(row({}), FRIEND)).toBeNull();
  });

  it('a wrap and an unwrap carry their amount; a private send has none, and never an estimate', () => {
    expect(activityItem(row({}), ME)).toEqual({ kind: 'wrap', account: ME, counterparty: ME, amount: 5n, amountPublic: true, disclosed: false, role: 'wrapped' });
    expect(activityItem(row({ kind: 'transfer', counterparty: FRIEND, amount: null }), FRIEND)).toEqual({ kind: 'transfer', account: ME, counterparty: FRIEND, amount: null, amountPublic: false, disclosed: false, role: 'received' });
    // Without an address there is no role.
    expect(activityItem(row({ kind: 'transfer', counterparty: FRIEND, amount: null }))).not.toHaveProperty('role');
  });

  it('a send whose amount was disclosed on chain shows that amount, marked as disclosed', () => {
    expect(activityItem(row({ kind: 'transfer', counterparty: FRIEND, amount: null, disclosed: 25n }))).toMatchObject({ amount: 25n, amountPublic: true, disclosed: true });
    // A wrap's own amount is not replaced by a disclosure of its reference.
    expect(activityItem(row({ disclosed: 9n }))).toMatchObject({ amount: 5n, disclosed: false });
  });
});

describe('composeWalletCoins', () => {
  const account = (coin: string, over: Partial<AccountRow> = {}): AccountRow => ({ coin, wrappedIn: 0n, unwrappedOut: 0n, wraps: 0, unwraps: 0, transfersOut: 0, transfersIn: 0, firstAt: 1, lastAt: 1, ...over });
  const card = (id: string): WalletCoin => ({ id, name: `Coin ${id}`, symbol: id.toUpperCase(), image: '', priceUsd: 0.01, pairedSymbol: 'ETH', privacyWrapper: `${id}-w`, privacyVault: '0xv' });

  it('lists each coin with its card, the public balance and the public record, most recently active first', () => {
    const out = composeWalletCoins(
      [account('a', { wrappedIn: 100n, unwrappedOut: 40n, wraps: 2, unwraps: 1, lastAt: 50 }), account('b', { transfersIn: 1, lastAt: 90 }), account('gone', { lastAt: 99 })],
      [card('a'), card('b')],
      new Map([['a', 7n]]),
    );
    expect(out.map((x) => x.coin.id)).toEqual(['b', 'a']);
    expect(out[1]).toEqual({ coin: card('a'), balance: 7n, wrappedIn: 100n, unwrappedOut: 40n, wraps: 2, unwraps: 1, transfersOut: 0, transfersIn: 0, privateSends: false, firstAt: 1, lastAt: 50 });
    // Received privately and never wrapped: the record says so, and there is no balance to show for it.
    expect(out[0]).toMatchObject({ balance: 0n, wrappedIn: 0n, transfersIn: 1, privateSends: true });
    expect(out[0]).not.toHaveProperty('privateBalance');
    expect(composeWalletCoins([], [], new Map())).toEqual([]);
  });
});

// ------------------------------------------------------------------ the hard rule, read side

const source = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
/** Every table a file names as `schema.<table>` (the file name `ponder.schema.ts` in a comment is not one). */
const tablesIn = (text: string) => new Set([...text.matchAll(/(?<!ponder\.)\bschema\.([A-Za-z]+)/g)].map((m) => m[1]!));
const routesIn = (text: string) => [...text.matchAll(/app\.(?:get|post|use)\('([^']+)'/g)].map((m) => m[1]!);
const coinFamily = new Set<string>(COIN_TABLES);

describe('agent coins’ endpoints and coins without an agent do not meet', () => {
  it('the schema has two families of tables with names that cannot be confused', () => {
    const tables = Object.entries(schema).flatMap(([name, t]) => {
      const sqlName = (t as unknown as Record<symbol, unknown>)[Symbol.for('drizzle:Name')];
      return typeof sqlName === 'string' ? [[name, sqlName] as const] : [];
    });
    expect(tables.length).toBeGreaterThan(40);
    const names = new Map(tables);
    for (const name of COIN_TABLES) expect(names.has(name), name).toBe(true);
    for (const name of TABLES) expect(names.has(name), name).toBe(true);
    for (const [name, sqlName] of tables) {
      const ours = /^(coin|privacy_)/.test(sqlName);
      expect(ours, `${name} (${sqlName})`).toBe(coinFamily.has(name));
    }
  });

  /**
   * Every route that existed before this path, with what a coin without an agent can be in it: nothing. Each reads
   * agent tables only (asserted below from the source), and this path's handlers write none of those tables.
   */
  const before: Record<string, string> = {
    '/graphql': 'GraphQL: `tokens`, `agents`, `trades`, `feeClaims`, `fuels`, `dailyStats`, `platformStats` and every other field that existed are agent tables; this path only adds fields of its own (`coins`, `coinTrades`, …)',
    '/': 'the same GraphQL endpoint',
    '/search': 'reads `token` and the social store',
    '/tokens/bumped': 'reads `token`',
    '/tokens/list': 'reads `token`',
    '/tokens/trending': 'scores `trade` rows and returns their `token` rows',
    '/leaderboards/:board': 'reads `token`, `feeAccrual`, `burn`, `agent`',
    '/creator/:address': 'reads `token`, `feeAccrual`, `feeClaim`, `feeSlot`, `feeCredit`',
    '/token/:id/fees': 'reads `token`, `feeAccrual`, `feeClaim`, `feeSlot`, `feeCredit`',
    '/platform/fees': 'reads `sourceStats`, `feeSlot`, `token`',
    '/market/:token': 'reads `token` (404 for anything else), `trade`, `platformStats`',
    '/treasury/:kernel': 'reads `token` and `agent` (404 without an agent)',
    '/holdings/:owner': 'reads `balance` joined to `token`',
    '/fuel/:from': 'reads `fuel`',
    '/platform/feed': 'reads `token`, `agent`, `feeClaim`, `milestone`, `platformStats`',
    '/stream': 'hints from `token`, `trade`, `agent`',
    '/internal/agent/:kernel/social': 'writes the social store for a kernel in `agent`',
  };
  const added = [
    '/coins/list',
    '/coin/:id',
    '/coin/:id/privacy',
    '/wallet/:address/privacy',
    // The plain coins in the site's general lists, the coin page's chart and the dollar prices of their pairs.
    '/coins/pair-prices',
    '/coins/trending',
    '/coins/search',
    '/coins/leaderboards/:board',
    '/coins/held/:owner',
    '/coin/:id/chart',
  ];

  it('every route that existed before is accounted for, and the routes of this path are the only additions', () => {
    const index = source('./index.ts');
    expect(routesIn(index).filter((r) => r !== '*').sort()).toEqual(Object.keys(before).sort());
    expect(routesIn(source('./coin-routes.ts')).sort()).toEqual([...added].sort());
    // The new routes share no path with an old one.
    expect(added.filter((r) => r in before)).toEqual([]);
  });

  it('no route or helper of the agent coins reads a table of this path', () => {
    for (const file of ['./index.ts', './stream.ts', './lists.ts', './platform-feed.ts', './platform-fees.ts', './wallet-slots.ts']) {
      const used = [...tablesIn(source(file))].filter((t) => coinFamily.has(t));
      expect(used, file).toEqual([]);
    }
    // index.ts mounts the new routes and does nothing else with them.
    expect(source('./index.ts').match(/registerCoinRoutes/g)).toHaveLength(2);
  });

  it('the routes of this path read its own tables only, so they can show no agent coin and change none of its figures', () => {
    const used = [...tablesIn(source('./coin-routes.ts'))];
    expect(used.length).toBeGreaterThan(5);
    expect(used.filter((t) => !coinFamily.has(t))).toEqual([]);
    expect(tablesIn(source('./coins.ts')).size).toBe(0);
    expect(tablesIn(source('./coin-usd.ts')).size).toBe(0);
    expect(tablesIn(source('./pair-prices.ts')).size).toBe(0);
    // Only this path's routes read the pair prices: no agent route or helper gains a dollar source from them.
    for (const file of ['./index.ts', './stream.ts', './lists.ts', './platform-feed.ts', './platform-fees.ts', './wallet-slots.ts']) {
      expect(source(file), file).not.toMatch(/pair-prices|coin-usd/);
    }
  });

  it('the snapshot and the handlers of the agent coins do not write a table of this path, and this path’s write none of theirs', () => {
    for (const file of ['../launcher.ts', '../market.ts', '../fees.ts', '../guardian.ts', '../reputation.ts', '../lib/market.ts', '../lib/ledger.ts', '../lib/store.ts', '../lib/swap-sync.ts']) {
      expect([...tablesIn(source(file))].filter((t) => coinFamily.has(t)), file).toEqual([]);
    }
    // snapshot.ts hands over to lib/coin-snapshot.ts and names none of this path's tables itself.
    expect([...tablesIn(source('../snapshot.ts'))].filter((t) => coinFamily.has(t))).toEqual([]);
    for (const file of ['../coin.ts', '../privacy.ts', '../lib/coin-snapshot.ts', '../lib/coin-receipt.ts']) {
      expect([...tablesIn(source(file))].filter((t) => !coinFamily.has(t)), file).toEqual([]);
    }
    // lib/coin-store.ts reads the agent coins' cached ETH/USD and nothing else of theirs (and never writes it:
    // coin.test.ts finds that row unchanged after a whole run).
    expect([...tablesIn(source('../lib/coin-store.ts'))].filter((t) => !coinFamily.has(t))).toEqual(['priceFeed']);
  });
});
