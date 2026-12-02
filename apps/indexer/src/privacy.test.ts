/**
 * The privacy handlers (src/privacy.ts), run against the real logs of a live wrapper: three transactions of Inco's cUSDC
 * wrapper on Base (test/fixtures/privacy-wrapper-receipts.json). Every coin with privacy gets the same wrapper contract,
 * so here the wrapped token (USDC) stands in for a Bootr coin: its row is seeded as a coin whose launcher recorded this
 * wrapper. The launcher's own `PrivacyEnabled` is encoded from its ABI (nothing of it is deployed yet). Ponder's modules
 * are stand-ins (test/fake-ponder.ts).
 */
import type { Address, Hex } from 'viem';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BootrCoinLauncherAbi } from '../abis/BootrCoinLauncher';
import { PrivacyWrapperAbi } from '../abis/PrivacyWrapper';
import { coinRow, encodeLog, launcherLog, type FixtureLog, type FixtureReceipt } from '../test/coin-fixtures';
import receipts from '../test/fixtures/privacy-wrapper-receipts.json';
import type { Handler, Row } from '../test/fake-ponder';
import { decodeLog } from './lib/coin-launch';

const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock('ponder:schema', async () => (await import('../test/fake-ponder')).schemaMock());
vi.mock('ponder', async () => (await import('../test/fake-ponder')).ponderMock());
vi.mock('ponder:registry', async () => (await import('../test/fake-ponder')).registryMock(handlers));
const ownClient = vi.hoisted(() => ({ getTransactionReceipt: vi.fn() }));
vi.mock('./lib/rpc', () => ({ rpcClient: () => ownClient }));

const LAUNCHER = '0x00000000000000000000000000000000000c01e5';
const WRAPPER = '0xff49729d315d923739a6c3dd72fddf1f97a58647';
const WRAPPER_FACTORY = '0x6f9a0ecd77c3dade8dc14a507cababfd746575f8';
const VAULT = '0x35a38efec618cd1924cbf4fb84be187323fa7e55';
/** The wrapped token of the real logs, standing in for a coin. */
const COIN = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const POOL = `0x${'c0'.repeat(32)}`;
const ZERO = '0x0000000000000000000000000000000000000000';
const ACCOUNT = '0xac20bfac11f47c870b5d7c6723ff2114dee2bb9c';
const FRIEND = '0x7f0b7b7b8a20fb817b2943fa7206be83053f07c6';
const AMOUNT = 579_333_586n;
const LAUNCH_TX = `0x${'1a'.repeat(32)}`;

let fake: typeof import('../test/fake-ponder');
let receiptCache: typeof import('./lib/coin-receipt');

beforeAll(async () => {
  vi.stubEnv('CHAIN_ID', '8453');
  vi.stubEnv('BOOTR_COIN_LAUNCHERS', `${LAUNCHER}@65000000`);
  vi.stubEnv('BOOTR_LAUNCH_HOOK_ADDRESS', '0x00000000000000000000000000000000000a1acc');
  vi.stubEnv('BOOTR_LAUNCH_FEE_ESCROW_ADDRESS', '0x00000000000000000000000000000000000b2bbb');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fake = await import('../test/fake-ponder');
  receiptCache = await import('./lib/coin-receipt');
  await import('./privacy');
});

beforeEach(() => receiptCache.resetReceipts());

async function world(o: { vaultRead?: 'ok' | 'fails' } = {}) {
  const { db, rows } = fake.fakeDb();
  const stored = new Map<string, { blockHash: string; logs: FixtureLog[] }>();
  const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
    if (functionName === 'commonVault' && o.vaultRead !== 'fails') return '0x35A38eFec618cD1924CBf4FB84bE187323Fa7E55';
    throw new Error(`no ${functionName}`);
  });
  const client = { getTransactionReceipt: vi.fn(async ({ hash }: { hash: string }) => stored.get(hash)!), readContract };
  const context = { db, client, chain: { id: 8453 } };
  /** Wrappers Ponder follows: the children of the launcher's `PrivacyEnabled`. */
  const wrappers = new Set<string>();
  const play = async (r: FixtureReceipt) => {
    const logs = [...r.logs].sort((a, b) => a.logIndex - b.logIndex);
    stored.set(r.txHash, { blockHash: r.blockHash, logs });
    for (const l of logs) {
      const address = l.address.toLowerCase();
      const [source, abi] = address === LAUNCHER ? ['BootrCoinLauncher', BootrCoinLauncherAbi as readonly unknown[]] : wrappers.has(address) ? ['PrivacyWrapper', PrivacyWrapperAbi as readonly unknown[]] : [null, null];
      if (!source || !abi) continue;
      const ev = decodeLog(abi, l as never);
      if (ev?.eventName === 'PrivacyEnabled') wrappers.add((ev.args.wrapper as string).toLowerCase());
      const handler = ev ? handlers.get(`${source}:${ev.eventName}`) : undefined;
      if (!ev || !handler) continue;
      await handler({
        event: {
          args: ev.args,
          log: { address: address as Address, logIndex: l.logIndex },
          transaction: { hash: r.txHash as Hex, from: r.from as Address },
          block: { number: BigInt(r.blockNumber), hash: r.blockHash as Hex, timestamp: BigInt(r.timestamp) },
        },
        context,
      });
    }
  };
  const seed = (table: string, row: Row) => db.insert({ name: table }).values(row);
  await seed('coin', coinRow({ id: COIN, poolId: POOL, launchTx: LAUNCH_TX, pairedSymbol: 'ETH' }));
  const coin = async () => (await db.find({ name: 'coin' }, { id: COIN }))!;
  /** The launcher records the wrapper, in the launch transaction or in a later one. */
  const enable = (o2: { tx?: string; created?: boolean; timestamp?: number } = {}) =>
    play({
      txHash: o2.tx ?? LAUNCH_TX,
      blockHash: `0x${'b0'.repeat(32)}`,
      blockNumber: 64_700_000,
      timestamp: o2.timestamp ?? 1_796_130_000,
      from: ACCOUNT,
      to: LAUNCHER,
      logs: [launcherLog(LAUNCHER, 'PrivacyEnabled', { token: COIN, wrapper: WRAPPER, wrapperFactory: WRAPPER_FACTORY, created: o2.created ?? true }, 9)],
    });
  return { db, rows, client, play, seed, coin, enable, wrappers };
}

describe('the privacy handlers', () => {
  it('are registered', () => {
    for (const name of ['BootrCoinLauncher:PrivacyEnabled', 'PrivacyWrapper:ConfidentialTransfer', 'PrivacyWrapper:Unwrapped', 'PrivacyWrapper:AmountDisclosed']) expect(handlers.has(name), name).toBe(true);
  });
});

describe('PrivacyEnabled', () => {
  it('at launch: the coin has privacy from its first block, with the wrapper, the vault and when', async () => {
    const w = await world();
    expect(await w.coin()).toMatchObject({ privacy: false, privacyWrapper: null });
    await w.enable();
    expect(await w.coin()).toMatchObject({ privacy: true, privacyWrapper: WRAPPER, privacyVault: VAULT, privacyEnabledAt: 1_796_130_000, privacyAtLaunch: true, privacyTx: LAUNCH_TX, wrappedTotal: 0n });
    expect(w.rows('privacyWrapper')).toEqual([
      { id: WRAPPER, coin: COIN, vault: VAULT, wrapperFactory: WRAPPER_FACTORY, created: true, atLaunch: true, enabledAt: 1_796_130_000, blockNumber: 64_700_000n, txHash: LAUNCH_TX },
    ]);
    expect(w.rows('coinStats')[0]).toMatchObject({ privacyCoins: 1 });
  });

  it('switched on later by the creator: not at launch, and a wrapper someone else had created is marked so', async () => {
    const w = await world();
    const tx = `0x${'2b'.repeat(32)}`;
    await w.enable({ tx, created: false, timestamp: 1_796_140_000 });
    expect(await w.coin()).toMatchObject({ privacy: true, privacyAtLaunch: false, privacyEnabledAt: 1_796_140_000, privacyTx: tx });
    expect(w.rows('privacyWrapper')[0]).toMatchObject({ created: false, atLaunch: false });
  });

  it('is taken once per coin, and only for a coin the indexer holds', async () => {
    const w = await world();
    await w.enable();
    await w.enable({ tx: `0x${'2c'.repeat(32)}`, timestamp: 1_796_150_000 });
    expect(await w.coin()).toMatchObject({ privacyEnabledAt: 1_796_130_000, privacyAtLaunch: true });
    expect(w.rows('privacyWrapper')).toHaveLength(1);
    expect(w.rows('coinStats')[0]).toMatchObject({ privacyCoins: 1 });

    const other = await world();
    await other.db.update({ name: 'coin' }, { id: COIN }).set({ id: `0x${'ee'.repeat(20)}` });
    const stranger = launcherLog(LAUNCHER, 'PrivacyEnabled', { token: `0x${'dd'.repeat(20)}`, wrapper: WRAPPER, wrapperFactory: WRAPPER_FACTORY, created: true }, 1);
    await other.play({ txHash: `0x${'2d'.repeat(32)}`, blockHash: `0x${'b1'.repeat(32)}`, blockNumber: 1, timestamp: 1, from: ACCOUNT, to: LAUNCHER, logs: [stranger] });
    expect(other.rows('privacyWrapper')).toEqual([]);
  });
});

describe('wrapper activity (the real cUSDC wrapper’s logs)', () => {
  it('a wrap: the account, the payer and the amount from the coin’s transfer into the vault (tx 0x8a0fcf88…f67b)', async () => {
    const w = await world();
    await w.enable();
    const r = receipts.wrap as FixtureReceipt;
    await w.play(r);
    expect(w.rows('privacyActivity')).toEqual([
      {
        id: `${r.txHash}-31`,
        coin: COIN,
        wrapper: WRAPPER,
        kind: 'wrap',
        account: ACCOUNT,
        counterparty: ACCOUNT,
        amount: AMOUNT,
        handle: '0xcea8949a9221a31939c51464358787f55bedde519dbc0a6be397275888870800',
        disclosed: null,
        txFrom: ACCOUNT,
        timestamp: r.timestamp,
        blockNumber: BigInt(r.blockNumber),
        logIndex: 31,
        txHash: r.txHash,
      },
    ]);
    expect(await w.coin()).toMatchObject({ wrappedTotal: AMOUNT, wraps: 1, unwraps: 0, privateTransfers: 0 });
    expect(w.rows('privacyAccount')).toEqual([
      { id: `${COIN}-${ACCOUNT}`, coin: COIN, account: ACCOUNT, wrappedIn: AMOUNT, unwrappedOut: 0n, wraps: 1, unwraps: 0, transfersOut: 0, transfersIn: 0, firstAt: r.timestamp, lastAt: r.timestamp },
    ]);
    expect(w.rows('coinStats')[0]).toMatchObject({ wraps: 1, unwraps: 0 });
    expect(w.client.getTransactionReceipt).toHaveBeenCalledTimes(1);
  });

  it('a private send: both addresses and the encrypted reference, never an amount (tx 0xfe11073a…98fb)', async () => {
    const w = await world();
    await w.enable();
    const r = receipts.privateTransfer as FixtureReceipt;
    await w.play(r);
    const rows = w.rows('privacyActivity');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'transfer', account: ACCOUNT, counterparty: FRIEND, amount: null, disclosed: null, handle: '0x81f233f8399d0ee13add077e613ad8db6429ad6372377e77ff62e21fe4f20800', logIndex: 33 });
    // Nothing that is an amount moved: the wrapped total and both accounts' amounts are as they were.
    expect(await w.coin()).toMatchObject({ wrappedTotal: 0n, wraps: 0, privateTransfers: 1 });
    const accounts = Object.fromEntries(w.rows('privacyAccount').map((a) => [a.account, a]));
    expect(accounts[ACCOUNT]).toMatchObject({ wrappedIn: 0n, unwrappedOut: 0n, transfersOut: 1, transfersIn: 0 });
    expect(accounts[FRIEND]).toMatchObject({ wrappedIn: 0n, unwrappedOut: 0n, transfersOut: 0, transfersIn: 1 });
    // No receipt is needed for a send.
    expect(w.client.getTransactionReceipt).not.toHaveBeenCalled();
  });

  it('an unwrap: one row from Unwrapped, none for its burn (tx 0xb4e7cc12…5eaf)', async () => {
    const w = await world();
    await w.enable();
    const r = receipts.unwrap as FixtureReceipt;
    await w.play(r);
    expect(w.rows('privacyActivity')).toHaveLength(1);
    expect(w.rows('privacyActivity')[0]).toMatchObject({ id: `${r.txHash}-38`, kind: 'unwrap', account: ACCOUNT, counterparty: ACCOUNT, amount: AMOUNT, handle: null });
    expect(w.rows('privacyAccount')[0]).toMatchObject({ unwrappedOut: AMOUNT, unwraps: 1, wraps: 0 });
    // Nothing was seen wrapped here, so the total stays at zero instead of going below it.
    expect(await w.coin()).toMatchObject({ wrappedTotal: 0n, unwraps: 1 });
  });

  it('the three in order: the total goes up by the wrap and down by the unwrap, and the account’s record is not a balance', async () => {
    const w = await world();
    await w.enable();
    await w.play(receipts.wrap as FixtureReceipt);
    await w.play(receipts.privateTransfer as FixtureReceipt);
    expect((await w.coin()).wrappedTotal).toBe(AMOUNT);
    await w.play(receipts.unwrap as FixtureReceipt);
    expect(await w.coin()).toMatchObject({ wrappedTotal: 0n, wraps: 1, unwraps: 1, privateTransfers: 1 });
    expect(w.rows('privacyActivity').map((a) => a.kind)).toEqual(['wrap', 'transfer', 'unwrap']);
    const mine = w.rows('privacyAccount').find((a) => a.account === ACCOUNT)!;
    // It wrapped 579.33, sent an unknown amount away and unwrapped 579.33: its balance is not in these numbers.
    expect(mine).toMatchObject({ wrappedIn: AMOUNT, unwrappedOut: AMOUNT, wraps: 1, unwraps: 1, transfersOut: 1, firstAt: receipts.wrap.timestamp, lastAt: receipts.unwrap.timestamp });
    expect(w.rows('coinStats')[0]).toMatchObject({ privacyCoins: 1, wraps: 1, unwraps: 1 });
  });

  it('nothing of a wrapper is written before the launcher recorded it', async () => {
    const w = await world();
    w.wrappers.add(WRAPPER);
    await w.play(receipts.wrap as FixtureReceipt);
    await w.play(receipts.unwrap as FixtureReceipt);
    expect(w.rows('privacyActivity')).toEqual([]);
    expect(await w.coin()).toMatchObject({ privacy: false, wrappedTotal: 0n, wraps: 0 });
  });

  it('matches a wrap without the vault’s address when the wrapper could not be asked, and records one without a deposit with no amount', async () => {
    const w = await world({ vaultRead: 'fails' });
    await w.enable();
    expect((await w.coin()).privacyVault).toBeNull();
    await w.play(receipts.wrap as FixtureReceipt);
    expect(w.rows('privacyActivity')[0]).toMatchObject({ kind: 'wrap', amount: AMOUNT, counterparty: ACCOUNT });

    // (a new store: the receipt remembered from the run above is forgotten with it)
    receiptCache.resetReceipts();
    const bare = await world();
    await bare.enable();
    const r = receipts.wrap as FixtureReceipt;
    await bare.play({ ...r, logs: r.logs.filter((l) => l.address !== COIN) });
    expect(bare.rows('privacyActivity')[0]).toMatchObject({ kind: 'wrap', account: ACCOUNT, counterparty: ZERO, amount: null });
    expect(await bare.coin()).toMatchObject({ wrappedTotal: 0n, wraps: 1 });
  });

  it('a disclosure makes one encrypted amount public on the rows that carry its reference', async () => {
    const w = await world();
    await w.enable();
    const r = receipts.privateTransfer as FixtureReceipt;
    await w.play(r);
    const handle = '0x81f233f8399d0ee13add077e613ad8db6429ad6372377e77ff62e21fe4f20800';
    const disclosure = (h: string, amount: bigint, logIndex: number) => encodeLog(PrivacyWrapperAbi, WRAPPER, 'AmountDisclosed', { encryptedAmount: h, amount }, logIndex);
    await w.play({ ...r, txHash: `0x${'d1'.repeat(32)}`, logs: [disclosure(`0x${'00'.repeat(32)}`, 1n, 1), disclosure(handle, 25_000_000n, 2)] });
    expect(w.rows('privacyActivity')[0]).toMatchObject({ kind: 'transfer', amount: null, disclosed: 25_000_000n });
  });

  it('writes no table of the agent coins', async () => {
    const w = await world();
    await w.enable();
    for (const r of Object.values(receipts)) await w.play(r as FixtureReceipt);
    expect(w.rows('privacyActivity')).toHaveLength(3);
    for (const table of fake.TABLES) expect(w.rows(table), table).toEqual([]);
  });
});
