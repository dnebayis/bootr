/**
 * Test data for coins without an agent (outside src/: Ponder runs every file under src/ that is not a test).
 *
 * Nothing of Bootr's own launch path is deployed yet. Its factory, hook and fee escrow are byte-identical copies of a
 * suite that is live on Base, so the receipts in fixtures/launch-suite-receipts.json are real transactions of that
 * suite; the launcher's own logs do not exist anywhere, so they are encoded here from its ABI.
 */
import { decodeEventLog, encodeAbiParameters, encodeEventTopics, type Abi, type Address, type Hex } from 'viem';

import { BootrCoinLauncherAbi } from '../abis/BootrCoinLauncher';

export type FixtureLog = { address: string; topics: string[]; data: string; logIndex: number };
export type FixtureReceipt = { txHash: string; blockHash: string; blockNumber: number; timestamp: number; from: string; to: string | null; logs: FixtureLog[] };

/** The live suite the receipts were saved from. */
export const LIVE = {
  hook: '0x5e320ea6278107968c119942e57d876c5f922acc',
  feeEscrow: '0x5dd237d1f716c65426ccd2fae82b95109825fa61',
  factory: '0x572e88d3cd7f23e4241eb6cedd96667271bf09a0',
  /** Who the live suite credits its protocol share to (on Bootr's factory: Bootr's treasury). */
  protocolRecipient: '0x7a2e54e3aa9c4d02f6c9b950dcd33054d2043829',
} as const;

export const POOL_MANAGER = '0x498581ff718922c3f8e6a244956af099b2652b2b';
export const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const NATIVE = '0x0000000000000000000000000000000000000000';
export const DEAD = '0x000000000000000000000000000000000000dead';

type Item = { type: string; name?: string; inputs?: readonly { name: string; type: string; indexed?: boolean }[] };
const fragmentOf = (abi: readonly unknown[], eventName: string) => (abi as readonly Item[]).find((i) => i.type === 'event' && i.name === eventName)!;

/** One log of `address`, encoded from an event of `abi`. */
export function encodeLog(abi: readonly unknown[], address: string, eventName: string, args: Record<string, unknown>, logIndex: number): FixtureLog {
  const ev = fragmentOf(abi, eventName);
  const topics = encodeEventTopics({ abi: [ev] as Abi, eventName, args: args as never }) as Hex[];
  const plain = ev.inputs!.filter((i) => !i.indexed);
  const data = encodeAbiParameters(plain as never, plain.map((i) => args[i.name]) as never);
  return { address, topics, data, logIndex };
}

/** One log of the coin launcher, encoded from its ABI. */
export const launcherLog = (launcher: string, eventName: string, args: Record<string, unknown>, logIndex: number) => encodeLog(BootrCoinLauncherAbi, launcher, eventName, args, logIndex);

/** Encode then decode an event's args, as Ponder hands a handler its `event.args`. */
export function argsOf(abi: readonly unknown[], eventName: string, args: Record<string, unknown>): Record<string, unknown> {
  const l = encodeLog(abi, NATIVE, eventName, args, 0);
  return decodeEventLog({ abi: [fragmentOf(abi, eventName)] as Abi, data: l.data as Hex, topics: l.topics as [Hex, ...Hex[]] }).args as unknown as Record<string, unknown>;
}

/**
 * A receipt's logs with the live suite's hook, escrow and factory logs re-addressed to another deployment of the same
 * bytecode (the addresses a test's env names): what Bootr's own suite would emit for the same transaction.
 */
export function readdress(logs: readonly FixtureLog[], to: { hook: string; feeEscrow: string; factory: string }): FixtureLog[] {
  const map: Record<string, string> = { [LIVE.hook]: to.hook.toLowerCase(), [LIVE.feeEscrow]: to.feeEscrow.toLowerCase(), [LIVE.factory]: to.factory.toLowerCase() };
  return logs.map((l) => ({ ...l, address: map[l.address.toLowerCase()] ?? l.address }));
}

export const addr = (a: string) => a.toLowerCase() as Address;

/**
 * A `coin` row as the launch handler writes it, for tests that start from a coin already launched: an untraded coin
 * with every figure at zero. `over` names what the test is about.
 */
export function coinRow(over: Record<string, unknown> & { id: string; poolId: string }): Record<string, unknown> & { id: string } {
  return {
    chainId: 8453,
    launcher: '0x00000000000000000000000000000000000c01e5',
    name: 'Test coin',
    symbol: 'TEST',
    image: '',
    metadata: '',
    context: '',
    creator: '0x00000000000000000000000000000000000000c1',
    hook: LIVE.hook,
    feeEscrow: LIVE.feeEscrow,
    pairedToken: NATIVE,
    pairedSymbol: 'ETH',
    pairedDecimals: 18,
    pairedPriced: true,
    coinIsToken0: false,
    tickSpacing: 200,
    startingTick: 0,
    tickLower: -887_200,
    tickUpper: 887_200,
    buyTaxBps: 50_000,
    sellTaxBps: 50_000,
    burnShareBps: 0,
    dividendShareBps: 0,
    platformShareBps: 3000,
    protocolBps: 1000,
    platformBps: 2700,
    creatorBps: 6300,
    rewardsBps: 0,
    burnBps: 0,
    dividendBps: 0,
    protocolRecipient: null,
    platformRecipient: '0x00000000000000000000000000000000000000f1',
    minDividendHolding: null,
    dividendContract: null,
    antiSnipe: false,
    metadataEditable: false,
    metadataLocked: false,
    metadataUpdatedAt: null,
    launchFeeWei: 0n,
    launchedAt: 1_796_000_000,
    launchBlock: 65_000_000n,
    launchTx: `0x${'1a'.repeat(32)}`,
    launchLogIndex: 0,
    totalSupply: 10n ** 27n,
    sqrtPriceX96: 0n,
    tick: 0,
    poolLiquidity: 0n,
    positionLiquidity: 0n,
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
    tradeCount: 0,
    volumeTotalUsd: 0,
    volumeTotalQuote: 0n,
    feesTotalUsd: 0,
    feesTotalQuote: 0n,
    feesProtocolUsd: 0,
    dividendsTotalUsd: 0,
    dividendsRedirectedUsd: 0,
    burnCreditedTotal: 0n,
    burnedTotal: 0n,
    deadBalance: 0n,
    lastTradeAt: null,
    holders: 0,
    privacy: false,
    privacyWrapper: null,
    privacyVault: null,
    privacyEnabledAt: null,
    privacyAtLaunch: false,
    privacyTx: null,
    wrappedTotal: 0n,
    wraps: 0,
    unwraps: 0,
    privateTransfers: 0,
    ...over,
  };
}
