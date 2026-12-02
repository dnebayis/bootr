/**
 * A launch of a coin without an agent, read from its receipt. The launcher is not deployed yet, so its own five logs are
 * encoded here from its ABI (abis/BootrCoinLauncher.ts, generated from the forge build) and appended to a real launch
 * receipt of the suite Bootr's factory is a byte-identical copy of (test/fixtures/launch-suite-receipts.json,
 * `launchWithDevBuy`, Base block 65153236): the factory's, the hook's, the PoolManager's and the coin's logs are real.
 */
import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { BootrCoinLauncherAbi } from '../../abis/BootrCoinLauncher';
import { argsOf as encodedArgs, launcherLog as encodeLauncherLog } from '../../test/coin-fixtures';
import suite from '../../test/fixtures/launch-suite-receipts.json';
import {
  COIN_TOPICS,
  coinEditPatch,
  coinLaunchFacts,
  coinPoolKey,
  coinSplit,
  decodeCoinEdit,
  decodeCoinLaunched,
  decodeLaunchSettings,
  decodePrivacyEnabled,
  protocolBpsOf,
  seededTicks,
  type AnyLog,
  type HookSlot,
} from './coin-launch';
import { hookSwaps } from './coin-swaps';
import { poolIdOf } from './pool';
import type { ReceiptLog } from './swaps';

const HOOK: Address = '0x5e320ea6278107968c119942e57d876c5f922acc';
const ESCROW: Address = '0x5dd237d1f716c65426ccd2fae82b95109825fa61';
const FACTORY: Address = '0x572e88d3cd7f23e4241eb6cedd96667271bf09a0';
const POOL_MANAGER: Address = '0x498581ff718922c3f8e6a244956af099b2652b2b';
const USDC: Address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const NATIVE: Address = '0x0000000000000000000000000000000000000000';
const LAUNCHER: Address = '0x00000000000000000000000000000000000c01e5';
const WRAPPER: Address = '0x00000000000000000000000000000000000c7a11';
const WRAPPER_FACTORY: Address = '0x6f9a0ecd77c3dade8dc14a507cababfd746575f8';
const PLATFORM: Address = '0x00000000000000000000000000000000000000f1';
/** The coin, its pool and its creator in the real receipt. */
const COIN: Address = '0x80ab1162758cb42a32b22f6f7c39749c8906cccc';
const POOL_ID: Hex = '0x545624d7a51f1be9b8981ca5274cd20e875e5774a8920ff120d72ac14d396b2f';
const CREATOR: Address = '0x2497aaaa2832b6e0ade9e09ec51911a4d955b33f';

const launcherLog = (eventName: string, args: Record<string, unknown>, logIndex: number) => encodeLauncherLog(LAUNCHER, eventName, args, logIndex) as AnyLog & { logIndex: number };
const argsOf = (eventName: string, args: Record<string, unknown>) => encodedArgs(BootrCoinLauncherAbi, eventName, args);

const real = suite.launchWithDevBuy.logs as (AnyLog & { logIndex: number })[];
const last = Math.max(...real.map((l) => l.logIndex));
const settings = {
  token: COIN,
  poolId: POOL_ID,
  hook: HOOK,
  feeEscrow: ESCROW,
  quoteToken: USDC,
  tickSpacing: 200,
  buyTaxBps: 100_000,
  sellTaxBps: 100_000,
  burnBps: 3000,
  dividendBps: 2000,
  antiSnipe: true,
  metadataEditable: true,
  privacy: true,
};
/** The launcher's logs of one launch with privacy and a launch fee, in the order `launch` emits them. */
const launcherLogs = [
  launcherLog('CoinLaunched', { token: COIN, creator: CREATOR, platformShareBps: 3000, platformRecipient: PLATFORM }, last + 1),
  launcherLog('LaunchContext', { token: COIN, context: '{"interface":"Bootr","platform":"bootr.fun","id":"draft-7"}' }, last + 2),
  launcherLog('LaunchSettings', settings, last + 3),
  launcherLog('PrivacyEnabled', { token: COIN, wrapper: WRAPPER, wrapperFactory: WRAPPER_FACTORY, created: true }, last + 4),
  launcherLog('LaunchFeePaid', { token: COIN, recipient: PLATFORM, amount: 500_000_000_000_000n }, last + 5),
];
const receipt = [...real, ...launcherLogs];
const facts = coinLaunchFacts(receipt, { token: COIN, launcher: LAUNCHER, poolManager: POOL_MANAGER, factory: FACTORY });

describe('topics of the launcher and of the launch events', () => {
  it('are pinned', () => {
    expect(COIN_TOPICS).toEqual({
      CoinLaunched: '0x92c8fe540e06fdf2c297f852fc037f39fa15822b06ded37ee4baee530a367e16',
      LaunchContext: '0xcb51cc1b0009060a63145e9faa643bafb337b78450fb734854d89a0cd87379e2',
      LaunchSettings: '0xea76f0d511d36354c0b7ff0d1275dc61824a279e641c61780ce708e67aa02890',
      PrivacyEnabled: '0x1e48f88a6e004c0deda30b6ba6492a2c30df6ea5b93a84a2463fca9755b94678',
      LaunchFeePaid: '0x4cef2d27cdf43d743c3c66401182e93989938e77d1be10f3ab9e6afdf799f839',
      CoinImageUpdated: '0xb826a744fe34e2b224707d36b6d49c70e3f10bd6426df3ec7dd13daee6cf9b22',
      CoinMetadataUpdated: '0xde29a24413bfd8c8ed7d08c224293d5bfdde799762790904947565fc6e7186af',
      CoinMetadataLocked: '0xf143429c183fb5f56b7021765532494727e7eafa1e892e92ac60cff7415223cf',
      QuoteBlockedUpdated: '0xc3620f22871bfa6ec17798659ebb68d0ec226f1a2d10a47cb2a42f6e14cb42a5',
      CoinDefaultsUpdated: '0x88ea6ee544955a4aeb97b8a58672c460c7c998e406715889cdc287c9fff42f4f',
      WrapperFactoryUpdated: '0x4460e1bc347f31cf7b93e84a1445f962dcb2017dfe1bf7486cfa6ffed4122f94',
      LaunchFeeUpdated: '0xc799be5eb19a1a6d6ba7368d21e2bc367c8a335e4a07cd3d954482e6f714d3c5',
      FeeSlotCreated: '0x469deeff2b590d3081d2dc6ce23639a193c35ede0f09cc48616e12528a220e1a',
      LaunchTaxConfigured: '0xca38976cd82d14818c38913aecbfb2384a94f680214aba7ed4d051ecff7c7750',
      Launched: '0x207384e895174175cc774fe7f7457b37c382f27ebf53d37d5257b862f80eaf9c',
      ExtraMetadataUpdated: '0x27a729742717a0c1b09846359a60355a196ed772277799e2d4c0b21be448ceab',
      DividendInitialized: '0xc56180cede74c8f7c321e696546b0611a03395b91026953292ae5d1de7c111e5',
      Initialize: '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438',
      ModifyLiquidity: '0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec',
    });
  });

  it('the suite’s launch events are in the real receipt under exactly these topics', () => {
    const topics = new Set(real.map((l) => l.topics[0]));
    for (const name of ['FeeSlotCreated', 'LaunchTaxConfigured', 'Launched', 'ExtraMetadataUpdated', 'DividendInitialized', 'Initialize', 'ModifyLiquidity'] as const) {
      expect(topics.has(COIN_TOPICS[name]), name).toBe(true);
    }
  });
});

describe('coinLaunchFacts', () => {
  it('reads the launcher’s own events', () => {
    expect(facts.launched).toEqual({ token: COIN, creator: CREATOR, platformShareBps: 3000, platformRecipient: PLATFORM, logIndex: last + 1 });
    expect(facts.settings).toEqual(settings);
    expect(facts.context).toBe('{"interface":"Bootr","platform":"bootr.fun","id":"draft-7"}');
    expect(facts.privacy).toEqual({ token: COIN, wrapper: WRAPPER, wrapperFactory: WRAPPER_FACTORY, created: true });
    expect(facts.launchFee).toEqual({ recipient: PLATFORM, amount: 500_000_000_000_000n });
  });

  it('reads the real suite logs of the same receipt: slots, policy, supply, opening tick, seeded band, genesis metadata, dividend tracker', () => {
    expect(facts.slots).toEqual([{ slot: 0, recipient: CREATOR, admin: CREATOR, weightBps: 10_000 }]);
    expect(facts.policy).toEqual({ protocolTaxShare: 10_000_000, minimumProtocolFeeRate: 500_000, maximumProtocolFeeRate: 1_000_000, recipient: '0x7a2e54e3aa9c4d02f6c9b950dcd33054d2043829' });
    expect(facts.minDividendHolding).toBe(10_000n * 10n ** 18n);
    expect(facts.launchSupply).toBe(10n ** 27n);
    // The coin is currency0 of its USDC pool; the whole supply is seeded one spacing above the opening tick, upwards.
    expect(facts.startingTick).toBe(-400_800);
    expect(facts.position).toMatchObject({ tickLower: -400_600, tickUpper: 887_200 });
    expect(facts.position!.liquidity).toBeGreaterThan(0n);
    expect(seededTicks(facts.startingTick!, true, 200)).toEqual({ tickLower: facts.position!.tickLower, tickUpper: facts.position!.tickUpper });
    expect(Object.keys(facts.extraMetadata).sort()).toEqual(['context', 'image', 'metadata']);
    expect(facts.dividendContract).toBe('0x505d58f1538b6d762db85c1613eb228f08a174ec');
  });

  it('the pool id of the key built from the settings is the receipt’s pool id', () => {
    const key = coinPoolKey(COIN, USDC, HOOK, 200);
    expect(key).toEqual({ currency0: COIN, currency1: USDC, fee: 0, tickSpacing: 200, hooks: HOOK });
    expect(poolIdOf(key)).toBe(POOL_ID);
    // Native ETH is the zero address and so always currency0.
    expect(coinPoolKey(COIN, NATIVE, HOOK, 200)).toMatchObject({ currency0: NATIVE, currency1: COIN });
  });

  it('ignores another coin’s launch, another launcher, and suite logs of other pools', () => {
    const other: Address = '0x00000000000000000000000000000000000ccccc';
    expect(coinLaunchFacts(receipt, { token: other, launcher: LAUNCHER, poolManager: POOL_MANAGER, factory: FACTORY })).toMatchObject({ launched: null, settings: null, slots: [], policy: null });
    // The same events from a contract that is not the launcher say nothing.
    const forged = launcherLogs.map((l) => ({ ...l, address: CREATOR }));
    expect(coinLaunchFacts([...real, ...forged], { token: COIN, launcher: LAUNCHER, poolManager: POOL_MANAGER, factory: FACTORY })).toMatchObject({ launched: null, settings: null, privacy: null });
    // A `LaunchSettings` naming another hook: that hook's (absent) logs are asked, the real hook's are not taken.
    const elsewhere = [...real, launcherLog('LaunchSettings', { ...settings, hook: WRAPPER }, last + 3)];
    expect(coinLaunchFacts(elsewhere, { token: COIN, launcher: LAUNCHER, poolManager: POOL_MANAGER, factory: FACTORY }).slots).toEqual([]);
    // With the factory named, its launch logs from any other address are passed over.
    expect(coinLaunchFacts(receipt, { token: COIN, launcher: LAUNCHER, poolManager: POOL_MANAGER, factory: WRAPPER }).policy).toBeNull();
    expect(coinLaunchFacts(receipt, { token: COIN, launcher: LAUNCHER, poolManager: POOL_MANAGER, factory: null }).policy).not.toBeNull();
  });

  it('a launch without privacy or a fee has neither', () => {
    const plain = [...real, launcherLogs[0]!, launcherLogs[1]!, launcherLog('LaunchSettings', { ...settings, privacy: false }, last + 3)];
    const f = coinLaunchFacts(plain, { token: COIN, launcher: LAUNCHER, poolManager: POOL_MANAGER, factory: FACTORY });
    expect(f.settings!.privacy).toBe(false);
    expect(f.privacy).toBeNull();
    expect(f.launchFee).toBeNull();
  });

  it('decodes the event args as Ponder hands them over', () => {
    expect(decodeCoinLaunched(argsOf('CoinLaunched', { token: COIN, creator: CREATOR, platformShareBps: 3000, platformRecipient: PLATFORM }))).toEqual({ token: COIN, creator: CREATOR, platformShareBps: 3000, platformRecipient: PLATFORM });
    expect(decodeLaunchSettings(argsOf('LaunchSettings', settings))).toEqual(settings);
    expect(decodePrivacyEnabled(argsOf('PrivacyEnabled', { token: COIN, wrapper: WRAPPER, wrapperFactory: WRAPPER_FACTORY, created: false }))).toEqual({ token: COIN, wrapper: WRAPPER, wrapperFactory: WRAPPER_FACTORY, created: false });
  });
});

describe('the split of the tax', () => {
  it('the protocol’s cut: a share of the tax between a floor and a cap of the trade', () => {
    expect(protocolBpsOf(50_000)).toBe(1000); // 5%: 10% of it is 0.5% of the trade
    expect(protocolBpsOf(15_000)).toBe(3333); // 1.5%: the 0.5% floor
    expect(protocolBpsOf(10_000)).toBe(5000); // 1%: the floor is half the tax
    expect(protocolBpsOf(100_000)).toBe(1000); // 10%: 1% of the trade, the cap
    expect(protocolBpsOf(0)).toBe(0);
    expect(protocolBpsOf(50_000, { protocolTaxShare: 20_000_000, minimumProtocolFeeRate: 0, maximumProtocolFeeRate: 100_000_000 })).toBe(2000);
  });

  it('the real launch: the split in bps of the tax is what the hook credited on its dev buy', () => {
    const split = coinSplit(facts.slots, { launcher: LAUNCHER, buyTaxBps: settings.buyTaxBps, burnShareBps: settings.burnBps, dividendShareBps: settings.dividendBps, policy: facts.policy });
    expect(split).toMatchObject({ protocolBps: 1000, burnBps: 2700, dividendBps: 1800, creatorBps: 4500, platformBps: 0, rewardsBps: 0 });
    expect(split.slots).toEqual([{ slot: 0, recipient: CREATOR, admin: CREATOR, weightBps: 10_000, kind: 'creator', bps: 4500 }]);
    // The dev buy put 5 USDC in at a 10% tax: 500,000 units of tax, of which the quote side was credited as follows.
    const [g] = hookSwaps(real as ReceiptLog[], { hook: HOOK, poolManager: POOL_MANAGER });
    const tax = 500_000n;
    const bps = (kind: string) => Number((g!.credits.find((c) => c.kind === kind)!.amount * 10_000n) / tax);
    expect(bps('protocol')).toBe(split.protocolBps);
    expect(bps('slot')).toBe(split.creatorBps);
    expect(bps('dividendRedirected')).toBe(split.dividendBps);
    // What is left of the tax is the burn, taken in the coin.
    expect(10_000 - Number((g!.quoteFee * 10_000n) / tax)).toBe(split.burnBps);
  });

  it('the launcher’s own layout: the locked platform slot first, the creator’s row, then extra rows', () => {
    const friend: Address = '0x00000000000000000000000000000000000000b2';
    const slots: HookSlot[] = [
      { slot: 0, recipient: PLATFORM, admin: LAUNCHER, weightBps: 3000 },
      { slot: 1, recipient: CREATOR, admin: CREATOR, weightBps: 5000 },
      { slot: 2, recipient: friend, admin: friend, weightBps: 1333 },
      { slot: 3, recipient: CREATOR, admin: friend, weightBps: 667 },
    ];
    const split = coinSplit(slots, { launcher: LAUNCHER.toUpperCase().replace('0X', '0x') as Address, buyTaxBps: 50_000, burnShareBps: 1000, dividendShareBps: 0, policy: null });
    expect(split.slots.map((s) => s.kind)).toEqual(['platform', 'creator', 'recipient', 'recipient']);
    // 5% tax: protocol 1000, pool 9000, burn 900, the slots share 8100 by weight with the remainder on the last one.
    expect(split.slots.map((s) => s.bps)).toEqual([2430, 4050, 1079, 541]);
    expect(split).toMatchObject({ protocolBps: 1000, platformBps: 2430, creatorBps: 4050, rewardsBps: 1620, burnBps: 900, dividendBps: 0 });
    expect(split.protocolBps + split.platformBps + split.creatorBps + split.rewardsBps + split.burnBps + split.dividendBps).toBe(10_000);
  });

  it('never calls a second slot of the launcher’s the platform’s, and survives a coin without slots', () => {
    const two: HookSlot[] = [
      { slot: 0, recipient: PLATFORM, admin: LAUNCHER, weightBps: 5000 },
      { slot: 1, recipient: CREATOR, admin: LAUNCHER, weightBps: 5000 },
    ];
    expect(coinSplit(two, { launcher: LAUNCHER, buyTaxBps: 50_000, burnShareBps: 0, dividendShareBps: 0, policy: null }).slots.map((s) => s.kind)).toEqual(['platform', null]);
    expect(coinSplit([], { launcher: LAUNCHER, buyTaxBps: 50_000, burnShareBps: 0, dividendShareBps: 0, policy: null })).toMatchObject({ slots: [], protocolBps: 1000, platformBps: 0, creatorBps: 0 });
  });
});

describe('small helpers', () => {
  it('the seeded band without a ModifyLiquidity: from the opening price to the far end on the coin’s side', () => {
    expect(seededTicks(-400_800, true, 200)).toEqual({ tickLower: -400_600, tickUpper: 887_200 });
    expect(seededTicks(201_000, false, 200)).toEqual({ tickLower: -887_200, tickUpper: 201_000 });
  });

  it('a creator’s edits: the image, the metadata, and the one-way lock', () => {
    expect(coinEditPatch(decodeCoinEdit('CoinImageUpdated', argsOf('CoinImageUpdated', { token: COIN, image: 'ipfs://new' }))!, 99)).toEqual({ image: 'ipfs://new', metadataUpdatedAt: 99 });
    expect(coinEditPatch(decodeCoinEdit('CoinMetadataUpdated', argsOf('CoinMetadataUpdated', { token: COIN, metadata: '{"description":"x"}' }))!, 100)).toEqual({ metadata: '{"description":"x"}', metadataUpdatedAt: 100 });
    expect(coinEditPatch(decodeCoinEdit('CoinMetadataLocked', argsOf('CoinMetadataLocked', { token: COIN }))!, 101)).toEqual({ metadataLocked: true, metadataEditable: false, metadataUpdatedAt: 101 });
    expect(decodeCoinEdit('CoinLaunched', { token: COIN })).toBeNull();
  });
});
