/**
 * The handlers of coins without an agent (src/coin.ts), run against real receipts: transactions of the live suite Bootr's
 * launch factory is a byte-identical copy of, saved from Base on 2026-12-02 (test/fixtures/launch-suite-receipts.json)
 * and re-addressed to the hook, escrow and factory this test's env names, plus the launcher's own logs encoded from its
 * ABI (test/coin-fixtures.ts). Ponder's modules are stand-ins (test/fake-ponder.ts).
 *
 * The last block is the hard rule of the design note's step 4: whatever these handlers do, no table of the agent coins
 * is written, and an agent coin's own transaction still produces exactly its production rows with this path switched on.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeEventLog, type Address, type Hex } from 'viem';

import { BootrCoinLauncherAbi } from '../abis/BootrCoinLauncher';
import { Erc20Abi } from '../abis/Erc20';
import { LaunchFactoryAbi, LaunchFeeEscrowAbi, LaunchHookAbi } from '../abis/LaunchSuite';
import { addr, coinRow, DEAD, encodeLog, launcherLog, LIVE, NATIVE, POOL_MANAGER, readdress, USDC, type FixtureLog, type FixtureReceipt } from '../test/coin-fixtures';
import agentSell from '../test/fixtures/cbb-v5-sell-late-transfer.json';
import agentCoins from '../test/fixtures/coins.json';
import suite from '../test/fixtures/launch-suite-receipts.json';
import type { Handler, Row } from '../test/fake-ponder';
import { decodeLog } from './lib/coin-launch';

const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock('ponder:schema', async () => (await import('../test/fake-ponder')).schemaMock());
vi.mock('ponder', async () => (await import('../test/fake-ponder')).ponderMock());
vi.mock('ponder:registry', async () => (await import('../test/fake-ponder')).registryMock(handlers));
const ownClient = vi.hoisted(() => ({ getTransactionReceipt: vi.fn(), multicall: vi.fn() }));
vi.mock('./lib/rpc', () => ({ rpcClient: () => ownClient }));

/** Bootr's own deployment of the suite, as this test's env names it. */
const OURS = { hook: '0x00000000000000000000000000000000000a1acc', feeEscrow: '0x00000000000000000000000000000000000b2bbb', factory: '0x00000000000000000000000000000000000c3bbb' } as const;
const LAUNCHER = '0x00000000000000000000000000000000000c01e5';
const PLATFORM = '0x00000000000000000000000000000000000000f1';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ETH_USD = 3000;

/** The coin, pool and creator of the real launch. */
const COIN = '0x80ab1162758cb42a32b22f6f7c39749c8906cccc';
const POOL_ID = '0x545624d7a51f1be9b8981ca5274cd20e875e5774a8920ff120d72ac14d396b2f';
const CREATOR = '0x2497aaaa2832b6e0ade9e09ec51911a4d955b33f';
const TRACKER = '0x505d58f1538b6d762db85c1613eb228f08a174ec';
/** A stock token of the factory's list: a paired asset without a USD price here. */
const STOCK = '0xb20000000000000000000078ee7ce2fe4908108c';
/** Inco's shared vault, as a wrapper's `commonVault()` answers. */
const VAULT = '0x35a38efec618cd1924cbf4fb84be187323fa7e55';

let fake: typeof import('../test/fake-ponder');
let receiptCache: typeof import('./lib/coin-receipt');

beforeAll(async () => {
  vi.stubEnv('CHAIN_ID', '8453');
  vi.stubEnv('BOOTR_COIN_LAUNCHERS', `${LAUNCHER}@65000000`);
  vi.stubEnv('BOOTR_LAUNCH_HOOK_ADDRESS', OURS.hook);
  vi.stubEnv('BOOTR_LAUNCH_FEE_ESCROW_ADDRESS', OURS.feeEscrow);
  vi.stubEnv('BOOTR_LAUNCH_FACTORY_ADDRESS', OURS.factory);
  // The agent paths are on as in production: their handlers are registered beside this path's.
  vi.stubEnv('BOOTR_LAUNCHERS', '0x01f290cc00000000000000000000000000000001@53219209');
  vi.stubEnv('BOOTR_CLANKER_LAUNCHERS', '0x01f290cc00000000000000000000000000000002@53400000');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fake = await import('../test/fake-ponder');
  receiptCache = await import('./lib/coin-receipt');
  await import('./coin');
  await import('./privacy');
  await import('./market');
  await import('./fees');
});

beforeEach(() => {
  receiptCache.resetReceipts();
  ownClient.getTransactionReceipt.mockReset();
});

/** A store with the agent coins' cached ETH/USD in it, and a way to play receipts through whatever Ponder would deliver. */
async function world(o: { registry?: 'ok' | 'fails' } = {}) {
  const { db, rows } = fake.fakeDb();
  const receipts = new Map<string, { blockHash: string; from: string; logs: FixtureLog[] }>();
  const readContract = vi.fn(async ({ functionName, address }: { functionName: string; address: string }) => {
    if (functionName === 'latestRoundData') return [0n, BigInt(ETH_USD) * 10n ** 8n, 0n, 1_796_000_000n, 0n];
    if (functionName === 'name') return 'Night Shift';
    // A paired asset's own symbol, with characters a page should not get.
    if (functionName === 'symbol') return address.toLowerCase() === STOCK ? 'AAPLc\u0000\n' : 'NIGHT';
    if (functionName === 'decimals') return 6;
    if (functionName === 'commonVault') return VAULT;
    // The factory's registry of paired assets: the stock token was registered with 8 decimals.
    if (functionName === 'quoteConfig' && address.toLowerCase() === OURS.factory && o.registry !== 'fails') return [true, 8, -1];
    throw new Error(`unexpected read ${functionName}`);
  });
  const client = { getTransactionReceipt: vi.fn(async ({ hash }: { hash: string }) => receipts.get(hash)!), readContract };
  const context = { db, client, chain: { id: 8453 } };
  const priceFeed = { id: 'ETH/USD', priceUsd: 2999, oracleUpdatedAt: 1, blockNumber: 1n };
  await db.insert({ name: 'priceFeed' }).values(priceFeed);
  /** Coins and wrappers Ponder follows as children of the launcher's events. */
  const coins = new Set<string>();

  const deliver = async (r: FixtureReceipt, l: FixtureLog) => {
    const address = l.address.toLowerCase();
    const topics = l.topics as [Hex, ...Hex[]];
    const event = (args: Record<string, unknown>) => ({
      args,
      log: { address: address as Address, logIndex: l.logIndex },
      transaction: { hash: r.txHash as Hex, from: r.from as Address },
      block: { number: BigInt(r.blockNumber), hash: r.blockHash as Hex, timestamp: BigInt(r.timestamp) },
    });
    const run = async (source: string, abi: readonly unknown[]) => {
      const ev = decodeLog(abi, l as never);
      const handler = ev ? handlers.get(`${source}:${ev.eventName}`) : undefined;
      if (ev && handler) await handler({ event: event(ev.args), context });
      return ev;
    };
    if (address === LAUNCHER) {
      const ev = await run('BootrCoinLauncher', BootrCoinLauncherAbi);
      if (ev?.eventName === 'CoinLaunched') coins.add((ev.args.token as string).toLowerCase());
    } else if (address === OURS.hook) await run('LaunchHook', LaunchHookAbi);
    else if (address === OURS.feeEscrow) await run('LaunchFeeEscrow', LaunchFeeEscrowAbi);
    else if (coins.has(address) && l.topics[0] === TRANSFER) await run('BootrCoin', Erc20Abi);
    // The agent paths' own contracts, at their real addresses (the live hook has the same events as Bootr's copy).
    else if (address === LIVE.hook) await run('ClankerV5Hook', LaunchHookAbi);
    else if (agentCoins.some((c) => c.id === address) && l.topics[0] === TRANSFER) {
      const ev = decodeEventLog({ abi: Erc20Abi, data: l.data as Hex, topics });
      await handlers.get('BootrToken:Transfer')!({ event: event(ev.args as Record<string, unknown>), context });
    }
  };
  /** Play one receipt in log order. `ours`: its suite logs come from Bootr's own deployment. */
  const play = async (receipt: FixtureReceipt, o: { ours?: boolean; extra?: FixtureLog[]; follow?: string[] } = {}) => {
    const logs = [...(o.ours === false ? receipt.logs : readdress(receipt.logs, OURS)), ...(o.extra ?? [])].sort((a, b) => a.logIndex - b.logIndex);
    for (const c of o.follow ?? []) coins.add(c);
    // A coin's logs reach its source from the block of its `CoinLaunched` on, the earlier ones of that block included.
    for (const l of logs) {
      if (l.address === LAUNCHER) {
        const ev = decodeLog(BootrCoinLauncherAbi, l as never);
        if (ev?.eventName === 'CoinLaunched') coins.add((ev.args.token as string).toLowerCase());
      }
    }
    receipts.set(receipt.txHash, { blockHash: receipt.blockHash, from: receipt.from, logs });
    const r = { ...receipt, logs };
    for (const l of logs) await deliver(r, l);
  };
  const seed = async (table: string, row: Row) => db.insert({ name: table }).values(row);
  const coin = async (id: string) => (await db.find({ name: 'coin' }, { id }))!;
  return { db, rows, client, context, play, seed, coin, priceFeed };
}

const launch = suite.launchWithDevBuy as FixtureReceipt;
const lastLog = Math.max(...launch.logs.map((l) => l.logIndex));
const settings = {
  token: COIN,
  poolId: POOL_ID,
  hook: OURS.hook as string,
  feeEscrow: OURS.feeEscrow as string,
  quoteToken: USDC,
  tickSpacing: 200,
  buyTaxBps: 100_000,
  sellTaxBps: 100_000,
  burnBps: 3000,
  dividendBps: 2000,
  antiSnipe: true,
  metadataEditable: true,
  privacy: false,
};
/** What `BootrCoinLauncher.launch` emits after the factory call, here for the real launch's coin. */
const launcherLogs = (over: Partial<typeof settings> = {}) => [
  launcherLog(LAUNCHER, 'CoinLaunched', { token: COIN, creator: CREATOR, platformShareBps: 3000, platformRecipient: PLATFORM }, lastLog + 1),
  launcherLog(LAUNCHER, 'LaunchContext', { token: COIN, context: '{"interface":"Bootr","platform":"bootr.fun","id":"draft-7"}' }, lastLog + 2),
  launcherLog(LAUNCHER, 'LaunchSettings', { ...settings, ...over }, lastLog + 3),
  launcherLog(LAUNCHER, 'LaunchFeePaid', { token: COIN, recipient: PLATFORM, amount: 500_000_000_000_000n }, lastLog + 5),
];

/** `LaunchBuyExecuted` of the real launch: 5 USDC in, the coins the creator received. */
const devBuy = launch.logs.flatMap((l) => {
  const ev = l.address === LIVE.factory ? decodeLog(LaunchFactoryAbi, l as never) : null;
  return ev?.eventName === 'LaunchBuyExecuted' ? [ev.args as { amountIn: bigint; amountOut: bigint }] : [];
})[0]!;

describe('the handlers of the agentless path', () => {
  it('are registered next to the agent coins’ handlers, and none listens to the PoolManager', () => {
    for (const name of [
      'BootrCoinLauncher:CoinLaunched',
      'BootrCoinLauncher:CoinImageUpdated',
      'BootrCoinLauncher:CoinMetadataUpdated',
      'BootrCoinLauncher:CoinMetadataLocked',
      'BootrCoinLauncher:CoinDefaultsUpdated',
      'BootrCoinLauncher:LaunchFeeUpdated',
      'BootrCoinLauncher:WrapperFactoryUpdated',
      'BootrCoinLauncher:QuoteBlockedUpdated',
      'BootrCoin:Transfer',
      'LaunchHook:Trade',
      'LaunchHook:FeeSlotRecipientUpdated',
      'LaunchHook:FeeSlotAdminUpdated',
      'LaunchFeeEscrow:Claimed',
      'BootrToken:Transfer',
      'ClankerV5Hook:CreatorTaxCredited',
    ]) {
      expect(handlers.has(name), name).toBe(true);
    }
    expect([...handlers.keys()].some((k) => k.startsWith('PoolManager'))).toBe(false);
  });
});

describe('a launch with a dev buy (the real receipt 0x2f774b3c…7f94 plus the launcher’s logs)', () => {
  it('writes the coin with its settings, pool, split and metadata', async () => {
    const w = await world();
    await w.play(launch, { extra: launcherLogs() });
    const c = await w.coin(COIN);
    expect(c).toMatchObject({
      id: COIN,
      chainId: 8453,
      launcher: LAUNCHER,
      name: 'Night Shift',
      symbol: 'NIGHT',
      context: '{"interface":"Bootr","platform":"bootr.fun","id":"draft-7"}',
      creator: CREATOR,
      poolId: POOL_ID,
      hook: OURS.hook,
      feeEscrow: OURS.feeEscrow,
      pairedToken: USDC,
      pairedSymbol: 'USDC',
      pairedDecimals: 6,
      pairedPriced: true,
      coinIsToken0: true,
      tickSpacing: 200,
      startingTick: -400_800,
      tickLower: -400_600,
      tickUpper: 887_200,
      buyTaxBps: 100_000,
      sellTaxBps: 100_000,
      burnShareBps: 3000,
      dividendShareBps: 2000,
      platformShareBps: 3000,
      protocolBps: 1000,
      burnBps: 2700,
      dividendBps: 1800,
      creatorBps: 4500,
      platformBps: 0,
      rewardsBps: 0,
      protocolRecipient: LIVE.protocolRecipient,
      platformRecipient: PLATFORM,
      minDividendHolding: 10_000n * 10n ** 18n,
      dividendContract: TRACKER,
      antiSnipe: true,
      metadataEditable: true,
      metadataLocked: false,
      launchFeeWei: 500_000_000_000_000n,
      launchedAt: launch.timestamp,
      launchBlock: BigInt(launch.blockNumber),
      launchTx: launch.txHash,
      launchLogIndex: lastLog + 1,
      totalSupply: 10n ** 27n,
      privacy: false,
      privacyWrapper: null,
      wrappedTotal: 0n,
    });
    // The coin's genesis keys are the real ones of that receipt; a string each, whatever its creator wrote.
    expect(typeof c.image).toBe('string');
    expect((c.image as string).length).toBeGreaterThan(0);
    expect(w.rows('coinPool')).toEqual([{ id: POOL_ID, coin: COIN, currency0: COIN, currency1: USDC, fee: 0, tickSpacing: 200, hooks: OURS.hook }]);
    expect(w.rows('coinFeeSlot')).toEqual([{ id: `${COIN}-0`, coin: COIN, slot: 0, recipient: CREATOR, admin: CREATOR, weightBps: 10_000, bps: 4500, kind: 'creator' }]);
  });

  it('replays the dev buy as the coin’s first trade, with the exact tax', async () => {
    const w = await world();
    await w.play(launch, { extra: launcherLogs() });
    const trades = w.rows('coinTrade');
    expect(trades).toHaveLength(1);
    const t = trades[0]!;
    expect(t).toMatchObject({
      id: `${launch.txHash}-194`,
      coin: COIN,
      trader: CREATOR,
      side: 'buy',
      amountToken: 1154821942077002853845110n,
      amountPaired: 4_635_000n,
      valueUsd: 4.635,
      feeQuote: 365_000n,
      feeToken: 33635590545932121956653n,
      timestamp: launch.timestamp,
      blockNumber: BigInt(launch.blockNumber),
      logIndex: 194,
      txHash: launch.txHash,
    });
    // The factory's own record of the buy: what went in is pool amount + tax, what came out pool amount − burn.
    expect((t.amountPaired as bigint) + (t.feeQuote as bigint)).toBe(devBuy.amountIn);
    expect((t.amountToken as bigint) - (t.feeToken as bigint)).toBe(devBuy.amountOut);
    const c = await w.coin(COIN);
    expect(c).toMatchObject({ tradeCount: 1, volumeTotalUsd: 4.635, volumeTotalQuote: 4_635_000n, feesTotalQuote: 365_000n, lastTradeAt: launch.timestamp, tick: -400_577, trades24h: 1, volume24hUsd: 4.635 });
    expect(c.priceUsd).toBe(t.priceUsd);
    expect(c.priceUsd as number).toBeGreaterThan(0);
    // USDC-paired: the price in the paired asset is the USD price, and the market cap is price × supply.
    expect(c.priceQuote as number).toBeCloseTo(c.priceUsd as number, 15);
    expect(c.marketCapUsd as number).toBeCloseTo((c.priceUsd as number) * 1e9, 3);
    expect(c.feesTotalUsd as number).toBeCloseTo(0.365 + 33635.590545932 * (c.priceUsd as number), 6);
    expect(c.feesTotalUsd).toBe(t.feeUsd);
  });

  it('books every credit of the dev buy: the creator’s slot, the burn, and what went to the protocol’s recipient', async () => {
    const w = await world();
    await w.play(launch, { extra: launcherLogs() });
    const credits = [...w.rows('coinFeeCredit')].sort((a, b) => (a.logIndex as number) - (b.logIndex as number));
    expect(credits.map((c) => [c.logIndex, c.kind, c.slot, c.recipient, c.asset, c.amount, c.amountUsd])).toEqual([
      [198, 'protocol', null, LIVE.protocolRecipient, USDC, 50_000n, 0.05],
      [200, 'creator', 0, CREATOR, USDC, 225_000n, 0.225],
      [202, 'dividendRedirected', null, LIVE.protocolRecipient, USDC, 90_000n, 0.09],
      [205, 'burn', null, DEAD, COIN, 33635590545932121956653n, expect.any(Number)],
    ]);
    expect(credits.every((c) => c.tradeId === `${launch.txHash}-194` && c.coin === COIN && c.poolId === POOL_ID)).toBe(true);
    const c = await w.coin(COIN);
    // No holder qualified for dividends yet, so that share went to the protocol's recipient with the protocol share.
    expect(c).toMatchObject({ feesProtocolUsd: 0.14, dividendsTotalUsd: 0, dividendsRedirectedUsd: 0.09, burnCreditedTotal: 33635590545932121956653n, burnedTotal: 0n });
    const balances = Object.fromEntries(w.rows('coinFeeBalance').map((b) => [`${b.kind}`, b]));
    expect(balances.protocol).toMatchObject({ recipient: LIVE.protocolRecipient, asset: USDC, coin: COIN, credited: 50_000n, claimed: 0n, outstanding: 50_000n, creditedUsd: 0.05 });
    expect(balances.dividendRedirected).toMatchObject({ recipient: LIVE.protocolRecipient, credited: 90_000n });
    expect(balances.creator).toMatchObject({ recipient: CREATOR, credited: 225_000n, creditedUsd: 0.225 });
    expect(balances.burn).toMatchObject({ recipient: DEAD, asset: COIN, credited: 33635590545932121956653n });
    expect(w.rows('coinStats')[0]).toMatchObject({
      id: 'global',
      coins: 1,
      trades: 1,
      volumeTotalUsd: 4.635,
      feesProtocolUsd: 0.14,
      feesCreatorUsd: 0.225,
      feesPlatformUsd: 0,
      feesDividendUsd: 0,
      launchFeesWei: 500_000_000_000_000n,
      ethPriceUsd: ETH_USD,
    });
  });

  it('replays the launch transaction’s transfers: the supply is where the chain has it', async () => {
    const w = await world();
    await w.play(launch, { extra: launcherLogs() });
    const balances = Object.fromEntries(w.rows('coinBalance').map((b) => [b.holder, b.amount]));
    expect(balances[CREATOR]).toBe(devBuy.amountOut);
    expect(balances[POOL_MANAGER]).toBe(998878813648468929082674555n);
    // The whole supply is accounted for, and three addresses hold some: the PoolManager, the creator, the hook's dust.
    expect(Object.values(balances).reduce((s: bigint, v) => s + (v as bigint), 0n)).toBe(10n ** 27n);
    expect((await w.coin(COIN)).holders).toBe(3);
  });

  it('reads the receipt once and applies nothing twice when the launch is delivered again', async () => {
    const w = await world();
    await w.play(launch, { extra: launcherLogs() });
    expect(w.client.getTransactionReceipt).toHaveBeenCalledTimes(1);
    expect(ownClient.getTransactionReceipt).not.toHaveBeenCalled();
    // The dev buy's own Trade, delivered live after the launch (it cannot be in a real run), is recognised as applied.
    const trade = readdress(launch.logs, OURS).find((l) => l.logIndex === 196)!;
    const ev = decodeLog(LaunchHookAbi, trade as never)!;
    await handlers.get('LaunchHook:Trade')!({
      event: { args: ev.args, log: { address: OURS.hook, logIndex: 196 }, transaction: { hash: launch.txHash, from: launch.from }, block: { number: BigInt(launch.blockNumber), hash: launch.blockHash, timestamp: BigInt(launch.timestamp) } },
      context: w.context,
    });
    expect(w.rows('coinTrade')).toHaveLength(1);
    expect(w.rows('coinFeeCredit')).toHaveLength(4);
    expect((await w.coin(COIN)).tradeCount).toBe(1);
  });

  it('skips a launch on a hook the indexer does not follow', async () => {
    const w = await world();
    await w.play(launch, { extra: launcherLogs({ hook: LIVE.hook }) });
    expect(w.rows('coin')).toEqual([]);
    expect(w.rows('coinPool')).toEqual([]);
    expect(w.rows('coinTrade')).toEqual([]);
  });

  it('a coin paired with another registered asset: named by the token, decimals as the factory registered it, no USD figures', async () => {
    const w = await world();
    await w.play(launch, { extra: launcherLogs({ quoteToken: STOCK }) });
    expect(await w.coin(COIN)).toMatchObject({ pairedToken: STOCK, pairedSymbol: 'AAPLc', pairedDecimals: 8, pairedPriced: false, coinIsToken0: true, priceUsd: 0, marketCapUsd: 0, volumeTotalUsd: 0, volumeTotalQuote: 4_635_000n });
    expect((await w.coin(COIN)).priceQuote as number).toBeGreaterThan(0);
    expect(w.rows('coinPool')[0]).toMatchObject({ currency0: COIN, currency1: STOCK });

    // The registry cannot be read: the token's own decimals() is taken.
    receiptCache.resetReceipts();
    const w2 = await world({ registry: 'fails' });
    await w2.play(launch, { extra: launcherLogs({ quoteToken: STOCK }) });
    expect(await w2.coin(COIN)).toMatchObject({ pairedSymbol: 'AAPLc', pairedDecimals: 6, pairedPriced: false });
  });

  it('a launch with privacy: PrivacyEnabled of the same receipt gives the coin its private version from the first block', async () => {
    const w = await world();
    const wrapper = '0x00000000000000000000000000000000000c7a11';
    const enabled = launcherLog(LAUNCHER, 'PrivacyEnabled', { token: COIN, wrapper, wrapperFactory: '0x6f9a0ecd77c3dade8dc14a507cababfd746575f8', created: true }, lastLog + 4);
    await w.play(launch, { extra: [...launcherLogs({ privacy: true }), enabled] });
    expect(await w.coin(COIN)).toMatchObject({ privacy: true, privacyWrapper: wrapper, privacyVault: VAULT, privacyAtLaunch: true, privacyEnabledAt: launch.timestamp, privacyTx: launch.txHash, tradeCount: 1 });
    expect(w.rows('privacyWrapper')).toEqual([
      { id: wrapper, coin: COIN, vault: VAULT, wrapperFactory: '0x6f9a0ecd77c3dade8dc14a507cababfd746575f8', created: true, atLaunch: true, enabledAt: launch.timestamp, blockNumber: BigInt(launch.blockNumber), txHash: launch.txHash },
    ]);
    expect(w.rows('coinStats')[0]).toMatchObject({ coins: 1, privacyCoins: 1 });
  });
});

describe('trades after launch (real receipts of other coins of the same suite, the coins seeded as launched)', () => {
  it('a sell with a burn and dividends: one trade, four credits, the seller’s coins leave their balance (tx 0xd674558c…cc40)', async () => {
    const r = suite.sellWithBurnAndDividend as FixtureReceipt;
    const coin = '0xab4307561ab648134b5645f837ed140bced1cccc';
    const pool = '0x07f90dd7f2e3531a9301bc9c0bda6a53bbb9c6ab8b3e63a6b2dc9c4cde7fec0f';
    const slotOwner = '0xc9f8c44825a32bb2d9c1786b32ddaff6e069b788';
    const w = await world();
    await w.seed('coin', coinRow({ id: coin, poolId: pool, pairedToken: USDC, pairedSymbol: 'USDC', pairedDecimals: 6, coinIsToken0: false, hook: OURS.hook }));
    await w.seed('coinPool', { id: pool, coin });
    await w.seed('coinFeeSlot', { id: `${coin}-0`, coin, slot: 0, recipient: PLATFORM, admin: LAUNCHER, kind: 'platform' });
    await w.seed('coinFeeSlot', { id: `${coin}-1`, coin, slot: 1, recipient: slotOwner, admin: slotOwner, kind: 'creator' });
    await w.seed('coinBalance', { id: `${coin}-${r.from}`, coin, holder: r.from, amount: 2_000_000n * 10n ** 18n, updatedAt: 0 });
    await w.play(r, { follow: [coin] });

    expect(w.rows('coinTrade')).toHaveLength(1);
    expect(w.rows('coinTrade')[0]).toMatchObject({ id: `${r.txHash}-54`, coin, trader: r.from, side: 'sell', amountToken: 1565289887262969470705255n, amountPaired: 6_292_742n, valueUsd: 6.292742, feeQuote: 184_964n, feeToken: 978918003291413052348n });
    // The seller's coins on chain: the pool's amount plus the burn.
    const left = (await w.db.find({ name: 'coinBalance' }, { id: `${coin}-${r.from}` }))!.amount as bigint;
    expect(2_000_000n * 10n ** 18n - left).toBe(1565289887262969470705255n + 978918003291413052348n);
    const credits = [...w.rows('coinFeeCredit')].sort((a, b) => (a.logIndex as number) - (b.logIndex as number));
    // The slot credit names the wallet of slot 1; the platform's slot 0 got nothing in this swap and is passed over.
    expect(credits.map((c) => [c.kind, c.slot, c.amount])).toEqual([
      ['protocol', null, 31_483n],
      ['creator', 1, 149_545n],
      ['dividend', null, 3_936n],
      ['burn', null, 978918003291413052348n],
    ]);
    const c = await w.coin(coin);
    expect(c).toMatchObject({ tradeCount: 1, feesProtocolUsd: 0.031483, dividendsTotalUsd: 0.003936, dividendContract: '0xe62bda9cfa3aa9e9916af175a41a8eb8abd7a03b', protocolRecipient: LIVE.protocolRecipient, burnCreditedTotal: 978918003291413052348n });
    expect(w.rows('coinStats')[0]).toMatchObject({ trades: 1, feesProtocolUsd: 0.031483, feesCreatorUsd: 0.149545, feesDividendUsd: 0.003936 });
  });

  it('a buy inside the anti-snipe window: the surcharge is booked apart and reaches the protocol’s recipient (tx 0x35eb16a8…ed10)', async () => {
    const r = suite.buyInAntiSnipeWindow as FixtureReceipt;
    const coin = '0xab5423c866b1eb1fe7281bb964766f2a0b93cccc';
    const pool = '0x01f99bf3c30350b66bd84f4ef89df37db770434835e3ce4667ce06ee24796673';
    const w = await world();
    await w.seed('coin', coinRow({ id: coin, poolId: pool, hook: OURS.hook }));
    await w.seed('coinPool', { id: pool, coin });
    await w.seed('coinFeeSlot', { id: `${coin}-0`, coin, slot: 0, recipient: '0x769ee19bc312cde52137e6adf427c174d7b38cc6', admin: LAUNCHER, kind: 'platform' });
    await w.play(r, { follow: [coin] });

    const t = w.rows('coinTrade')[0]!;
    expect(t).toMatchObject({ side: 'buy', amountPaired: 93168316831683168n, amountToken: 31752911047235867924671112n, feeQuote: 5841584158415841n, feeToken: 0n });
    // 0.0932 ETH through the pool at 3000 USD, and a tax of 0.00584 ETH: most of it the surcharge.
    expect(t.valueUsd).toBeCloseTo(279.50495, 4);
    expect(t.feeUsd).toBeCloseTo(17.524752, 5);
    expect(w.rows('coinFeeCredit').map((c) => [c.kind, c.slot, c.amount]).sort()).toEqual(
      [
        ['antiSnipe', null, 4851485148514851n],
        ['platform', 0, 495049504950495n],
        ['protocol', null, 495049504950495n],
      ].sort(),
    );
    const c = await w.coin(coin);
    expect(c.feesProtocolUsd as number).toBeCloseTo((495049504950495 + 4851485148514851) / 1e18 * ETH_USD, 5);
    expect(w.rows('coinStats')[0]!.feesPlatformUsd as number).toBeCloseTo(1.485149, 5);
    // The buyer's coins arrive with the PoolManager's transfer.
    expect((await w.db.find({ name: 'coinBalance' }, { id: `${coin}-${r.from}` }))!.amount).toBe(31752911047235867924671112n);
    expect(c.holders).toBe(1);
  });

  it('a coin paired with a stock token trades in that token: exact amounts, no USD figures (tx 0x56768bbf…f2ba)', async () => {
    const r = suite.sellForStockToken as FixtureReceipt;
    const coin = '0xcf8966bc1d72bbc7781db7382737c675e952cccc';
    const pool = '0x240941af7b5ea318f5df4b9fe5a1dbff9b05d0c9c8c0c28eb557ce5360f8ff20';
    const stock = '0xb20000000000000000000078ee7ce2fe4908108c';
    const w = await world();
    // Its own symbol() says USDC here on purpose: without a price by address it is still not valued as one.
    await w.seed('coin', coinRow({ id: coin, poolId: pool, hook: OURS.hook, pairedToken: stock, pairedSymbol: 'USDC', pairedDecimals: 6, pairedPriced: false }));
    await w.seed('coinPool', { id: pool, coin });
    await w.play(r, { follow: [coin] });
    expect(w.rows('coinTrade')[0]).toMatchObject({ side: 'sell', amountPaired: 47_310_454n, feeQuote: 1_419_313n, valueUsd: 0, feeUsd: 0, priceUsd: 0 });
    const c = await w.coin(coin);
    expect(c).toMatchObject({ volumeTotalUsd: 0, volumeTotalQuote: 47_310_454n, feesTotalQuote: 1_419_313n, priceUsd: 0, marketCapUsd: 0 });
    expect(c.priceQuote as number).toBeGreaterThan(0);
    expect(w.rows('coinFeeCredit').every((x) => x.amountUsd === 0 && x.asset === stock)).toBe(true);
    // A credit to a slot the indexer does not know is still booked, as an extra row's.
    expect(w.rows('coinFeeCredit').map((x) => x.kind).sort()).toEqual(['dividend', 'protocol', 'recipient']);
  });

  it('drops a Trade of a pool no followed launcher launched', async () => {
    const w = await world();
    await w.play(suite.sellWithBurnAndDividend as FixtureReceipt);
    expect(w.rows('coinTrade')).toEqual([]);
    expect(w.rows('coinFeeCredit')).toEqual([]);
    expect(w.client.getTransactionReceipt).not.toHaveBeenCalled();
  });

  it('reads a receipt again from the indexer’s own client when the cached one is of another block', async () => {
    const r = suite.buyInAntiSnipeWindow as FixtureReceipt;
    const coin = '0xab5423c866b1eb1fe7281bb964766f2a0b93cccc';
    const pool = '0x01f99bf3c30350b66bd84f4ef89df37db770434835e3ce4667ce06ee24796673';
    const w = await world();
    await w.seed('coin', coinRow({ id: coin, poolId: pool, hook: OURS.hook }));
    await w.seed('coinPool', { id: pool, coin });
    const logs = readdress(r.logs, OURS);
    w.client.getTransactionReceipt.mockImplementation(async () => ({ blockHash: `0x${'77'.repeat(32)}`, from: r.from, logs: [] }));
    ownClient.getTransactionReceipt.mockResolvedValue({ blockHash: r.blockHash, logs });
    await w.play(r);
    expect(ownClient.getTransactionReceipt).toHaveBeenCalledTimes(1);
    expect(w.rows('coinTrade')).toHaveLength(1);
  });
});

describe('escrow payouts', () => {
  const claim = suite.escrowClaim as FixtureReceipt;
  const recipient = '0x18cb24f7500c46a9e3de2f7c0102ce4cea8cd89c';
  const paid = 248611429488895650n;
  const balance = (coin: string, kind: string, credited: bigint, over: Record<string, unknown> = {}) => ({
    id: `${recipient}-${NATIVE}-${coin}-${kind}`,
    recipient,
    asset: NATIVE,
    coin,
    kind,
    credited,
    claimed: 0n,
    outstanding: credited,
    creditedUsd: 0,
    claimedUsd: 0,
    ...over,
  });
  const a = addr('0x000000000000000000000000000000000000aaaa');
  const b = addr('0x000000000000000000000000000000000000bbbb');

  it('a real payout is split over the recipient’s rows of that asset, per coin and kind, in full when it covers them (tx 0x54b6c8b6…7ce3)', async () => {
    const w = await world();
    await w.seed('coin', coinRow({ id: a, poolId: `0x${'a1'.repeat(32)}` }));
    await w.seed('coin', coinRow({ id: b, poolId: `0x${'b1'.repeat(32)}` }));
    // The wallet is the creator of both coins and holds the platform slot of one: three balances, two kinds.
    await w.seed('coinFeeBalance', balance(a, 'creator', 100_000_000_000_000_000n));
    await w.seed('coinFeeBalance', balance(a, 'platform', 48_611_429_488_895_650n));
    await w.seed('coinFeeBalance', balance(b, 'creator', 100_000_000_000_000_000n));
    // Another asset and another wallet are not touched.
    await w.seed('coinFeeBalance', balance(b, 'creator', 5n, { id: 'other-asset', asset: USDC }));
    await w.play(claim);

    const claims = [...w.rows('coinFeeClaim')].sort((x, y) => String(x.id).localeCompare(String(y.id)));
    expect(claims.map((c) => [c.coin, c.kind, c.amount, c.amountUsd])).toEqual([
      [a, 'creator', 100_000_000_000_000_000n, 300],
      [a, 'platform', 48_611_429_488_895_650n, 145.834288],
      [b, 'creator', 100_000_000_000_000_000n, 300],
    ]);
    expect(claims.reduce((s, c) => s + (c.amount as bigint), 0n)).toBe(paid);
    expect(claims.every((c) => c.recipient === recipient && c.destination === recipient && c.asset === NATIVE && c.txHash === claim.txHash && c.logIndex === 28)).toBe(true);
    for (const row of w.rows('coinFeeBalance').filter((x) => x.asset === NATIVE)) expect(row).toMatchObject({ outstanding: 0n, claimed: row.credited });
    expect((await w.db.find({ name: 'coinFeeBalance' }, { id: 'other-asset' }))!.claimed).toBe(0n);
    expect(w.rows('coinStats')[0]!.feesClaimedUsd).toBe(745.834288);
  });

  it('a payout smaller than what the rows hold is shared pro rata, and one larger than them leaves the excess unbooked', async () => {
    const w = await world();
    await w.seed('coin', coinRow({ id: a, poolId: `0x${'a1'.repeat(32)}` }));
    await w.seed('coinFeeBalance', balance(a, 'creator', paid * 3n));
    await w.seed('coinFeeBalance', balance(a, 'platform', paid));
    await w.play(claim);
    expect(w.rows('coinFeeClaim').map((c) => [c.kind, c.amount]).sort()).toEqual([
      ['creator', (paid * 3n) / 4n],
      ['platform', paid - (paid * 3n) / 4n],
    ]);

    const w2 = await world();
    await w2.seed('coin', coinRow({ id: a, poolId: `0x${'a1'.repeat(32)}` }));
    await w2.seed('coinFeeBalance', balance(a, 'creator', 1_000n));
    await w2.play(claim);
    expect(w2.rows('coinFeeClaim').map((c) => c.amount)).toEqual([1_000n]);
  });

  it('a payout to a wallet the indexer holds no balance for writes nothing', async () => {
    const w = await world();
    await w.play(claim);
    expect(w.rows('coinFeeClaim')).toEqual([]);
    expect(w.rows('coinStats')).toEqual([]);
  });

  it('the dead address claiming a coin is that coin’s burn reaching it', async () => {
    const w = await world();
    await w.seed('coin', coinRow({ id: a, poolId: `0x${'a1'.repeat(32)}`, priceUsd: 0.002, burnCreditedTotal: 700n * 10n ** 18n }));
    await w.seed('coinFeeBalance', balance(a, 'burn', 700n * 10n ** 18n, { id: `${DEAD}-${a}-${a}-burn`, recipient: DEAD, asset: a }));
    const log = encodeLog(LaunchFeeEscrowAbi, OURS.feeEscrow, 'Claimed', { recipient: DEAD, currency: a, destination: DEAD, amount: 700n * 10n ** 18n }, 3);
    await w.play({ ...claim, txHash: `0x${'c1'.repeat(32)}`, logs: [log] });
    expect(w.rows('coinFeeClaim')[0]).toMatchObject({ coin: a, kind: 'burn', asset: a, amount: 700n * 10n ** 18n, amountUsd: 1.4 });
    expect((await w.coin(a)).burnedTotal).toBe(700n * 10n ** 18n);
  });
});

describe('fee slots and the launcher’s own events', () => {
  it('a slot admin moving the recipient updates the slot and leaves a record (tx 0xde9604a9…4c19)', async () => {
    const r = suite.slotRecipientUpdate as FixtureReceipt;
    const coin = addr('0x000000000000000000000000000000000000aaaa');
    const pool = '0x5356a5ab9dad1e136bd0535eade77e36406528259b9f9b9976d081db8dfb5e7d';
    const [from, to] = ['0x5d802e2fe48392c104ce0401c7eca8a4456f1f16', '0x465f96c7333b5d7bac695a42628c6a0e39489dcc'];
    const w = await world();
    await w.seed('coinPool', { id: pool, coin });
    await w.seed('coinFeeSlot', { id: `${coin}-0`, coin, slot: 0, recipient: from, admin: to, kind: 'creator', weightBps: 10_000, bps: 9000 });
    await w.play(r);
    expect(w.rows('coinFeeSlot')[0]).toMatchObject({ recipient: to, admin: to, kind: 'creator' });
    expect(w.rows('coinFeeSlotUpdate')).toEqual([{ id: `${r.txHash}-46`, coin, slot: 0, field: 'recipient', from, to, timestamp: r.timestamp, blockNumber: BigInt(r.blockNumber), txHash: r.txHash }]);
    // An admin handing the slot over (encoded from the ABI: no saved transaction has one).
    const next = '0x00000000000000000000000000000000000000ad';
    await w.play({ ...r, txHash: `0x${'d2'.repeat(32)}`, logs: [encodeLog(LaunchHookAbi, OURS.hook, 'FeeSlotAdminUpdated', { poolId: pool, slotIndex: 0n, oldAdmin: to, newAdmin: next }, 9)] });
    expect(w.rows('coinFeeSlot')[0]).toMatchObject({ recipient: to, admin: next });
    expect(w.rows('coinFeeSlotUpdate').map((u) => u.field)).toEqual(['recipient', 'admin']);
  });

  it('the creator’s edits follow the chain, and only for coins of ours', async () => {
    const w = await world();
    await w.play(launch, { extra: launcherLogs() });
    const tx = { ...launch, txHash: `0x${'e1'.repeat(32)}`, timestamp: launch.timestamp + 60 };
    await w.play({ ...tx, logs: [launcherLog(LAUNCHER, 'CoinImageUpdated', { token: COIN, image: 'ipfs://new-image' }, 1), launcherLog(LAUNCHER, 'CoinMetadataUpdated', { token: COIN, metadata: '{"description":"hello"}' }, 2)] });
    expect(await w.coin(COIN)).toMatchObject({ image: 'ipfs://new-image', metadata: '{"description":"hello"}', metadataEditable: true, metadataLocked: false, metadataUpdatedAt: launch.timestamp + 60 });
    await w.play({ ...tx, txHash: `0x${'e2'.repeat(32)}`, timestamp: launch.timestamp + 120, logs: [launcherLog(LAUNCHER, 'CoinMetadataLocked', { token: COIN }, 1), launcherLog(LAUNCHER, 'CoinImageUpdated', { token: PLATFORM, image: 'x' }, 2)] });
    expect(await w.coin(COIN)).toMatchObject({ image: 'ipfs://new-image', metadataEditable: false, metadataLocked: true, metadataUpdatedAt: launch.timestamp + 120 });
    expect(w.rows('coin')).toHaveLength(1);
  });

  it('the owner’s settings: launch terms, launch fee, wrapper factory, blocked paired assets', async () => {
    const w = await world();
    const tx = { ...launch, txHash: `0x${'f1'.repeat(32)}`, timestamp: 1_796_000_100 };
    const factory = '0x6f9a0ecd77c3dade8dc14a507cababfd746575f8';
    await w.play({
      ...tx,
      logs: [
        launcherLog(LAUNCHER, 'CoinDefaultsUpdated', { defaults: { platformShareBps: 3000, platformRecipient: PLATFORM, minTaxBps: 10_000, maxTaxBps: 50_000, maxRewardRows: 5 } }, 1),
        launcherLog(LAUNCHER, 'WrapperFactoryUpdated', { wrapperFactory: factory }, 2),
        launcherLog(LAUNCHER, 'LaunchFeeUpdated', { launchFeeWei: 500_000_000_000_000n }, 3),
        launcherLog(LAUNCHER, 'QuoteBlockedUpdated', { quote: USDC, blocked: true }, 4),
      ],
    });
    expect(w.rows('coinLauncher')).toEqual([
      { id: LAUNCHER, platformShareBps: 3000, platformRecipient: PLATFORM, minTaxBps: 10_000, maxTaxBps: 50_000, maxRewardRows: 5, launchFeeWei: 500_000_000_000_000n, wrapperFactory: factory, updatedAt: 1_796_000_100 },
    ]);
    expect(w.rows('coinQuoteBlocked')).toEqual([{ id: `${LAUNCHER}-${USDC}`, launcher: LAUNCHER, quote: USDC, blocked: true, updatedAt: 1_796_000_100, txHash: tx.txHash }]);
    await w.play({ ...tx, txHash: `0x${'f2'.repeat(32)}`, timestamp: 1_796_000_200, logs: [launcherLog(LAUNCHER, 'QuoteBlockedUpdated', { quote: USDC, blocked: false }, 1), launcherLog(LAUNCHER, 'WrapperFactoryUpdated', { wrapperFactory: NATIVE }, 2)] });
    expect(w.rows('coinQuoteBlocked')[0]).toMatchObject({ blocked: false, updatedAt: 1_796_000_200 });
    expect(w.rows('coinLauncher')[0]).toMatchObject({ wrapperFactory: NATIVE, platformShareBps: 3000, launchFeeWei: 500_000_000_000_000n });
  });
});

describe('agent coins are not touched (design note step 4, the hard rule)', () => {
  /** Every table an agent coin's reader gets its data from. */
  const agentTables = () => fake.TABLES;

  it('a launch, trades on three pairs, payouts, a slot change and edits write no agent table, and leave the agent coins’ ETH/USD as it was', async () => {
    const w = await world();
    await w.play(launch, { extra: launcherLogs() });
    for (const [key, coin, pool, over] of [
      ['sellWithBurnAndDividend', '0xab4307561ab648134b5645f837ed140bced1cccc', '0x07f90dd7f2e3531a9301bc9c0bda6a53bbb9c6ab8b3e63a6b2dc9c4cde7fec0f', { pairedToken: USDC, pairedSymbol: 'USDC', pairedDecimals: 6 }],
      ['buyInAntiSnipeWindow', '0xab5423c866b1eb1fe7281bb964766f2a0b93cccc', '0x01f99bf3c30350b66bd84f4ef89df37db770434835e3ce4667ce06ee24796673', {}],
      ['sellForStockToken', '0xcf8966bc1d72bbc7781db7382737c675e952cccc', '0x240941af7b5ea318f5df4b9fe5a1dbff9b05d0c9c8c0c28eb557ce5360f8ff20', { pairedToken: '0xb20000000000000000000078ee7ce2fe4908108c', pairedSymbol: 'XYZc', pairedDecimals: 6, pairedPriced: false }],
    ] as const) {
      await w.seed('coin', coinRow({ id: coin, poolId: pool, hook: OURS.hook, ...over }));
      await w.seed('coinPool', { id: pool, coin });
      await w.play(suite[key] as FixtureReceipt, { follow: [coin] });
    }
    await w.seed('coinFeeBalance', { id: 'x', recipient: '0x18cb24f7500c46a9e3de2f7c0102ce4cea8cd89c', asset: NATIVE, coin: COIN, kind: 'creator', credited: 1n, claimed: 0n, outstanding: 1n, creditedUsd: 0, claimedUsd: 0 });
    await w.play(suite.escrowClaim as FixtureReceipt);
    await w.play({ ...launch, txHash: `0x${'e1'.repeat(32)}`, logs: [launcherLog(LAUNCHER, 'CoinMetadataLocked', { token: COIN }, 1)] });

    // The path did its work …
    expect(w.rows('coin')).toHaveLength(4);
    expect(w.rows('coinTrade')).toHaveLength(4);
    expect(w.rows('coinFeeClaim')).toHaveLength(1);
    // … and of the agent coins' tables only the ETH/USD row this test put there exists, unchanged.
    for (const table of agentTables()) {
      expect(w.rows(table), table).toEqual(table === 'priceFeed' ? [w.priceFeed] : []);
    }
  });

  it('an agent coin’s own sell, with this path on, writes exactly its production trade and nothing in this path’s tables (tx 0x19f40935…5a45)', async () => {
    const f = agentSell as unknown as FixtureReceipt & { trades: Record<string, unknown>[] };
    const c = agentCoins.find((x) => x.symbol === 'CBB')!;
    const w = await world();
    const trade = f.trades[0]!;
    // ETH/USD as production had it for this trade, cached at its block.
    const { coinPriceInQuote } = await import('./lib/price');
    const { poolManagerSwaps } = await import('./lib/swaps');
    const swap = poolManagerSwaps(f.logs as never, POOL_MANAGER)[0]!;
    const ethUsd = Math.round(((trade.priceUsd as number) / coinPriceInQuote(swap.sqrtPriceX96, c.coinIsToken0, c.pairedDecimals)) * 1e6) / 1e6;
    await w.db.update({ name: 'priceFeed' }, { id: 'ETH/USD' }).set({ priceUsd: ethUsd, blockNumber: BigInt(f.blockNumber) });
    await w.seed('token', {
      ...c,
      sqrtPriceX96: 0n,
      totalSupply: BigInt(c.totalSupply),
      deadBalance: BigInt(c.deadBalance),
      positionLiquidity: BigInt(c.positionLiquidity),
      poolLiquidity: BigInt(c.poolLiquidity),
      tick: 0,
      priceWeth: 0,
      priceQuote: 0,
      priceUsd: 0,
      marketCapUsd: 0,
      liquidityUsd: 0,
      volume24hUsd: 0,
      volume7dUsd: 0,
      fees24hUsd: 0,
      change24hPct: null,
      trades24h: 0,
      volumeTotalUsd: 0,
      feesTotalUsd: 0,
      burnedTotal: 0n,
      lastTradeAt: 0,
      holders: 0,
      graduated: true,
      graduatedAt: 1,
      dividendContract: null,
      dividendsTotalUsd: 0,
      dividendsRedirectedUsd: 0,
    });
    await w.seed('pool', { id: c.poolId, token: c.id, currency0: NATIVE, currency1: c.id });
    await w.play(f, { ours: false });

    expect(w.rows('trade')).toEqual([{ ...trade, amountToken: BigInt(trade.amountToken as string), amountPaired: BigInt(trade.amountPaired as string), blockNumber: BigInt(trade.blockNumber as string) }]);
    for (const table of fake.COIN_TABLES) expect(w.rows(table), table).toEqual([]);
  });
});
