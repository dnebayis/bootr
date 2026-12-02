/**
 * What a launch of a coin without an agent says, read from its receipt (docs/design/private-launches.md sections 2.4
 * and 3.1; packages/contracts/src/BootrCoinLauncher.sol). No Ponder imports: the handlers in src/coin.ts are thin
 * wrappers around these.
 *
 * One launch emits, in this order: the factory suite's own logs (the coin's genesis `ExtraMetadataUpdated` and
 * `DividendInitialized`, the PoolManager's `Initialize` and `ModifyLiquidity`, the hook's `FeeSlotCreated` per slot,
 * the factory's `LaunchTaxConfigured` and `Launched`, and the dev buy), then the launcher's `CoinLaunched`,
 * `LaunchContext`, `LaunchSettings`, `PrivacyEnabled` (a launch with privacy) and `LaunchFeePaid` (a non-zero fee).
 */
import { decodeEventLog, toEventSelector, type Address, type Hex } from 'viem';

import { BootrCoinLauncherAbi } from '../../abis/BootrCoinLauncher';
import { LaunchFactoryAbi, LaunchHookAbi, LaunchTokenAbi, PoolManagerLaunchEventsAbi } from '../../abis/LaunchSuite';
import { REWARD_BPS_TOTAL } from './fees';
import type { PoolKey } from './pool';

const lc = <T extends string>(a: T) => a.toLowerCase() as T;

export type AnyLog = { address: string; topics: readonly Hex[] | [Hex, ...Hex[]] | []; data: Hex; logIndex?: number | null };

type Decoded = { eventName: string; args: Record<string, unknown> };

export function decodeLog(abi: readonly unknown[], l: AnyLog): Decoded | null {
  try {
    return decodeEventLog({ abi: abi as never, data: l.data, topics: l.topics as [Hex, ...Hex[]] }) as unknown as Decoded;
  } catch {
    return null;
  }
}

/** The factory's 1e8 scale for rates and shares (1e8 = 100%). */
export const SUITE_SCALE = 100_000_000;
/** Hundredths of a bip (the launcher's tax unit, 1e6 = 100%) to the factory's 1e8 rate scale. */
export const TAX_RATE_MULTIPLIER = 100;
/** `launchSupply()` of the factory as copied (1,000,000,000 coins, 18 decimals), used when the receipt names none. */
export const DEFAULT_LAUNCH_SUPPLY = 10n ** 27n;
/** Uniswap v4's `TickMath.MAX_TICK`. */
const MAX_TICK = 887_272;

/**
 * The protocol's cut of the tax, as the factory admitted it for a pool (`LaunchTaxConfigured.admittedPolicy`): a share
 * of the tax, never below `minimumProtocolFeeRate` or above `maximumProtocolFeeRate` of the trade, paid to
 * `recipient`. On Bootr's own factory the recipient is Bootr's treasury (design note section 2.2).
 */
export type ProtocolPolicy = { protocolTaxShare: number; minimumProtocolFeeRate: number; maximumProtocolFeeRate: number; recipient: Address | null };
/** The settings decided for the factory (design note D2): 10% of the tax, at least 0.5% and at most 1% of the trade. */
export const DEFAULT_PROTOCOL_POLICY: ProtocolPolicy = { protocolTaxShare: 10_000_000, minimumProtocolFeeRate: 500_000, maximumProtocolFeeRate: 1_000_000, recipient: null };

/** The protocol's cut in bps of the tax, rounded down (a 5% tax: 1000; a 1.5% tax: 3333). `taxPips`: hundredths of a bip. */
export function protocolBpsOf(taxPips: number, policy: Pick<ProtocolPolicy, 'protocolTaxShare' | 'minimumProtocolFeeRate' | 'maximumProtocolFeeRate'> = DEFAULT_PROTOCOL_POLICY): number {
  if (taxPips <= 0) return 0;
  const taxRate = taxPips * TAX_RATE_MULTIPLIER;
  const share = Math.floor((taxRate * policy.protocolTaxShare) / SUITE_SCALE);
  const rate = Math.min(Math.min(Math.max(share, policy.minimumProtocolFeeRate), policy.maximumProtocolFeeRate), taxRate);
  return Math.floor((rate * REWARD_BPS_TOTAL) / taxRate);
}

/** One fee slot of a pool as the hook registered it (`FeeSlotCreated` / `poolFeeSlots`). */
export type HookSlot = { slot: number; recipient: Address; admin: Address; weightBps: number };

/** `CoinLaunched` of the launcher. `platformShareBps` is the locked slot's share of the pool left after the protocol share. */
export type CoinLaunchedArgs = { token: Address; creator: Address; platformShareBps: number; platformRecipient: Address };

/** `LaunchSettings` of the launcher: the pool and the creator's settings. Shares are bps of the pool left after the protocol share. */
export type LaunchSettingsArgs = {
  token: Address;
  poolId: Hex;
  hook: Address;
  feeEscrow: Address;
  /** The paired asset; native ETH is the zero address. */
  quoteToken: Address;
  tickSpacing: number;
  /** Hundredths of a bip: 15_000 = 1.5%. */
  buyTaxBps: number;
  sellTaxBps: number;
  burnBps: number;
  dividendBps: number;
  antiSnipe: boolean;
  metadataEditable: boolean;
  /** The creator chose privacy at launch (`PrivacyEnabled` follows in the same receipt). */
  privacy: boolean;
};

/** `PrivacyEnabled`: the coin's private version. `created` false: the wrapper factory already had it. */
export type PrivacyEnabledArgs = { token: Address; wrapper: Address; wrapperFactory: Address; created: boolean };

export type CoinLaunchFacts = {
  launched: (CoinLaunchedArgs & { logIndex: number | null }) | null;
  settings: LaunchSettingsArgs | null;
  /** `LaunchContext.context`, else the coin's genesis `context` key. */
  context: string | null;
  privacy: PrivacyEnabledArgs | null;
  /** `LaunchFeePaid`: the flat launch fee and who received it; null when the fee was zero. */
  launchFee: { recipient: Address; amount: bigint } | null;
  /** `FeeSlotCreated` of the coin's pool, in slot order. */
  slots: HookSlot[];
  /** `LaunchTaxConfigured.admittedPolicy.protocolFeeConfiguration`. */
  policy: ProtocolPolicy | null;
  /** `LaunchTaxConfigured.taxConfiguration.minimumDividendHolding` (raw coin units). */
  minDividendHolding: bigint | null;
  /** `Launched.launchSupply`. */
  launchSupply: bigint | null;
  /** `Initialize.tick`: the pool's opening tick, in the pool's own frame. */
  startingTick: number | null;
  /** The seeded band: the first `ModifyLiquidity` range of the pool and the liquidity added in the receipt. */
  position: { tickLower: number; tickUpper: number; liquidity: bigint } | null;
  /** The coin's genesis `ExtraMetadataUpdated(factory, key, value)`: `image`, `metadata`, `context`. */
  extraMetadata: Record<string, string>;
  /** The coin's `DividendInitialized`: its holder-dividend tracker, null without dividends. */
  dividendContract: Address | null;
};

export function decodeCoinLaunched(args: Record<string, unknown>): CoinLaunchedArgs {
  return {
    token: lc(args.token as Address),
    creator: lc(args.creator as Address),
    platformShareBps: Number(args.platformShareBps),
    platformRecipient: lc(args.platformRecipient as Address),
  };
}

export function decodeLaunchSettings(args: Record<string, unknown>): LaunchSettingsArgs {
  return {
    token: lc(args.token as Address),
    poolId: lc(args.poolId as Hex),
    hook: lc(args.hook as Address),
    feeEscrow: lc(args.feeEscrow as Address),
    quoteToken: lc(args.quoteToken as Address),
    tickSpacing: Number(args.tickSpacing),
    buyTaxBps: Number(args.buyTaxBps),
    sellTaxBps: Number(args.sellTaxBps),
    burnBps: Number(args.burnBps),
    dividendBps: Number(args.dividendBps),
    antiSnipe: Boolean(args.antiSnipe),
    metadataEditable: Boolean(args.metadataEditable),
    privacy: Boolean(args.privacy),
  };
}

export function decodePrivacyEnabled(args: Record<string, unknown>): PrivacyEnabledArgs {
  return {
    token: lc(args.token as Address),
    wrapper: lc(args.wrapper as Address),
    wrapperFactory: lc(args.wrapperFactory as Address),
    created: Boolean(args.created),
  };
}

/**
 * Read a launch receipt for `token`: the launcher's own events (from `launcher` alone), the hook's `FeeSlotCreated`,
 * the factory's `LaunchTaxConfigured` and `Launched`, the PoolManager's `Initialize` and `ModifyLiquidity`, and the
 * coin's genesis `ExtraMetadataUpdated` and `DividendInitialized`. Logs of other coins, pools and emitters are ignored;
 * the hook is the one `LaunchSettings` names, so a log is never taken on the word of another contract.
 */
export function coinLaunchFacts(logs: readonly AnyLog[], a: { token: Address; launcher: Address; poolManager: Address; factory: Address | null }): CoinLaunchFacts {
  const token = lc(a.token);
  const launcher = lc(a.launcher);
  const out: CoinLaunchFacts = {
    launched: null,
    settings: null,
    context: null,
    privacy: null,
    launchFee: null,
    slots: [],
    policy: null,
    minDividendHolding: null,
    launchSupply: null,
    startingTick: null,
    position: null,
    extraMetadata: {},
    dividendContract: null,
  };
  for (const l of logs) {
    if (lc(l.address) !== launcher) continue;
    const ev = decodeLog(BootrCoinLauncherAbi, l);
    if (!ev || lc(ev.args.token as string) !== token) continue;
    if (ev.eventName === 'CoinLaunched') out.launched = { ...decodeCoinLaunched(ev.args), logIndex: l.logIndex ?? null };
    else if (ev.eventName === 'LaunchSettings') out.settings = decodeLaunchSettings(ev.args);
    else if (ev.eventName === 'LaunchContext') out.context = ev.args.context as string;
    else if (ev.eventName === 'PrivacyEnabled') out.privacy = decodePrivacyEnabled(ev.args);
    else if (ev.eventName === 'LaunchFeePaid') out.launchFee = { recipient: lc(ev.args.recipient as Address), amount: ev.args.amount as bigint };
  }
  const settings = out.settings;
  if (!settings) return out;
  const poolId = settings.poolId;
  let liquidity = 0n;
  for (const l of logs) {
    const addr = lc(l.address);
    if (addr === launcher) continue;
    if (addr === settings.hook) {
      const ev = decodeLog(LaunchHookAbi, l);
      if (ev?.eventName === 'FeeSlotCreated' && lc(ev.args.poolId as Hex) === poolId) {
        out.slots.push({
          slot: Number(ev.args.slotIndex),
          recipient: lc(ev.args.recipient as Address),
          admin: lc(ev.args.admin as Address),
          weightBps: Number(ev.args.weightBps),
        });
      }
    } else if (addr === token) {
      const ev = decodeLog(LaunchTokenAbi, l);
      if (ev?.eventName === 'ExtraMetadataUpdated') out.extraMetadata[ev.args.metadataKey as string] = ev.args.metadataValue as string;
      else if (ev?.eventName === 'DividendInitialized') out.dividendContract = lc(ev.args.dividendContract as Address);
    } else if (addr === lc(a.poolManager)) {
      if (!l.topics[1] || lc(l.topics[1]) !== poolId) continue;
      const ev = decodeLog(PoolManagerLaunchEventsAbi, l);
      if (ev?.eventName === 'Initialize') out.startingTick = Number(ev.args.tick);
      else if (ev?.eventName === 'ModifyLiquidity') {
        const delta = ev.args.liquidityDelta as bigint;
        if (delta > 0n) {
          if (!out.position) out.position = { tickLower: Number(ev.args.tickLower), tickUpper: Number(ev.args.tickUpper), liquidity: 0n };
          liquidity += delta;
        }
      }
    } else if (!a.factory || addr === lc(a.factory)) {
      const ev = decodeLog(LaunchFactoryAbi, l);
      if (ev?.eventName === 'LaunchTaxConfigured' && lc(ev.args.token as Address) === token) {
        const p = (ev.args.admittedPolicy as { protocolFeeConfiguration: Record<string, unknown> }).protocolFeeConfiguration;
        out.policy = {
          protocolTaxShare: Number(p.protocolTaxShare),
          minimumProtocolFeeRate: Number(p.minimumProtocolFeeRate),
          maximumProtocolFeeRate: Number(p.maximumProtocolFeeRate),
          recipient: lc(p.protocolFeeRecipient as Address),
        };
        out.minDividendHolding = (ev.args.taxConfiguration as Record<string, unknown>).minimumDividendHolding as bigint;
      } else if (ev?.eventName === 'Launched' && lc(ev.args.token as Address) === token) {
        out.launchSupply = ev.args.launchSupply as bigint;
      }
    }
  }
  if (out.position) out.position.liquidity = liquidity;
  out.slots.sort((x, y) => x.slot - y.slot);
  if (out.context === null && out.extraMetadata.context !== undefined) out.context = out.extraMetadata.context;
  return out;
}

/** The v4 pool key the factory builds: currencies sorted (native ETH, the zero address, is always currency0), fee 0. */
export function coinPoolKey(token: Address, quote: Address, hook: Address, tickSpacing: number): PoolKey {
  const coinIsToken0 = BigInt(token) < BigInt(quote);
  return {
    currency0: lc(coinIsToken0 ? token : quote),
    currency1: lc(coinIsToken0 ? quote : token),
    fee: 0,
    tickSpacing,
    hooks: lc(hook),
  };
}

/**
 * The seeded range when the receipt carries no `ModifyLiquidity` (a launch receipt always does; this only keeps a row
 * whole): the supply sits single-sided from the opening price upwards in the coin's price, to the far end of the usable
 * range on the coin's side. With the coin as currency0 the band starts one spacing above the opening tick, as the real
 * launch in coin-launch.test.ts shows (opening tick -400,800, band from -400,600); the mirror case is taken at the
 * opening tick itself.
 */
export function seededTicks(startingTick: number, coinIsToken0: boolean, tickSpacing: number) {
  const edge = Math.floor(MAX_TICK / tickSpacing) * tickSpacing;
  return coinIsToken0 ? { tickLower: startingTick + tickSpacing, tickUpper: edge } : { tickLower: -edge, tickUpper: startingTick };
}

/**
 * Who a fee slot of a coin without an agent pays: `platform` (the locked first slot, the launcher is its admin),
 * `creator` (the creator's own row, the first one with another admin) or `recipient` (an extra reward row).
 */
export type CoinSlotKind = 'platform' | 'creator' | 'recipient';
/** Every kind a credit of the hook can have: the slot kinds, and what is not a slot. */
export type CoinFeeKind = CoinSlotKind | 'burn' | 'dividend' | 'dividendRedirected' | 'protocol' | 'antiSnipe' | 'integrator';
export const COIN_FEE_KINDS: readonly CoinFeeKind[] = ['platform', 'creator', 'recipient', 'burn', 'dividend', 'dividendRedirected', 'protocol', 'antiSnipe', 'integrator'];

export type CoinSlot = HookSlot & { kind: CoinSlotKind | null; /** The slot's part of the buy tax in bps of the tax. */ bps: number };

/**
 * The split of a coin's buy tax in bps of the tax, summing to 10_000: the protocol's cut first (`protocolBpsOf`), then of
 * what is left the burn (`burnShareBps`, taken in the coin) and the holder dividends (`dividendShareBps`), and the fee
 * slots share the rest by their hook weights, each rounded down with the remainder on the last slot, as the hook does
 * with wei. Kinds by admin: the launcher's slot is the platform's (the creator cannot make one: a row's admin may not
 * be the launcher), the first other slot the creator's own row, every later one an extra reward row. A second slot of
 * the launcher's stays without a kind: the launcher never creates one.
 */
export function coinSplit(
  slots: readonly HookSlot[],
  a: { launcher: Address; buyTaxBps: number; burnShareBps: number; dividendShareBps: number; policy: Pick<ProtocolPolicy, 'protocolTaxShare' | 'minimumProtocolFeeRate' | 'maximumProtocolFeeRate'> | null },
): { slots: CoinSlot[]; protocolBps: number; platformBps: number; creatorBps: number; rewardsBps: number; burnBps: number; dividendBps: number } {
  const launcher = lc(a.launcher);
  const protocolBps = protocolBpsOf(a.buyTaxBps, a.policy ?? DEFAULT_PROTOCOL_POLICY);
  const pool = REWARD_BPS_TOTAL - protocolBps;
  const burnBps = Math.floor((pool * a.burnShareBps) / REWARD_BPS_TOTAL);
  const dividendBps = Math.floor((pool * a.dividendShareBps) / REWARD_BPS_TOTAL);
  const rest = pool - burnBps - dividendBps;
  const paid = slots.map((s) => Math.floor((rest * s.weightBps) / REWARD_BPS_TOTAL));
  if (paid.length > 0) paid[paid.length - 1] = paid[paid.length - 1]! + rest - paid.reduce((x, y) => x + y, 0);
  let platformSeen = false;
  let creatorSeen = false;
  const out: CoinSlot[] = slots.map((s, i) => {
    let kind: CoinSlotKind | null;
    if (lc(s.admin) === launcher) {
      kind = platformSeen ? null : 'platform';
      platformSeen = true;
    } else {
      kind = creatorSeen ? 'recipient' : 'creator';
      creatorSeen = true;
    }
    return { slot: s.slot, recipient: lc(s.recipient), admin: lc(s.admin), weightBps: s.weightBps, kind, bps: paid[i]! };
  });
  const sum = (k: CoinSlotKind) => out.filter((s) => s.kind === k).reduce((x, s) => x + s.bps, 0);
  // Without slots (never the case for a launch of this launcher) the slots' part stays unassigned rather than guessed.
  return { slots: out, protocolBps, platformBps: sum('platform'), creatorBps: sum('creator'), rewardsBps: sum('recipient'), burnBps, dividendBps };
}

/** A creator's edit through the launcher (`CoinImageUpdated` / `CoinMetadataUpdated` / `CoinMetadataLocked`). */
export type CoinEdit = { token: Address; field: 'image' | 'metadata' | 'lock'; value: string | null };

export function decodeCoinEdit(eventName: string, args: Record<string, unknown>): CoinEdit | null {
  const token = lc(args.token as Address);
  if (eventName === 'CoinImageUpdated') return { token, field: 'image', value: args.image as string };
  if (eventName === 'CoinMetadataUpdated') return { token, field: 'metadata', value: args.metadata as string };
  if (eventName === 'CoinMetadataLocked') return { token, field: 'lock', value: null };
  return null;
}

/**
 * The coin row patch for an edit: the image or the metadata JSON as the chain now has it, or the one-way lock. The
 * launcher only emits these for the coin's creator while the coin is editable, so the indexer mirrors them as they come.
 */
export function coinEditPatch(e: CoinEdit, ts: number): { image?: string; metadata?: string; metadataLocked?: boolean; metadataEditable?: boolean; metadataUpdatedAt: number } {
  if (e.field === 'image') return { image: e.value ?? '', metadataUpdatedAt: ts };
  if (e.field === 'metadata') return { metadata: e.value ?? '', metadataUpdatedAt: ts };
  return { metadataLocked: true, metadataEditable: false, metadataUpdatedAt: ts };
}

const topic = (abi: readonly unknown[], name: string) => toEventSelector((abi as readonly { type: string; name?: string }[]).find((i) => i.type === 'event' && i.name === name)! as never);

/** topic0 of the events this path reads, from the generated ABIs (pinned by coin-launch.test.ts and coin-swaps.test.ts). */
export const COIN_TOPICS = {
  CoinLaunched: topic(BootrCoinLauncherAbi, 'CoinLaunched'),
  LaunchContext: topic(BootrCoinLauncherAbi, 'LaunchContext'),
  LaunchSettings: topic(BootrCoinLauncherAbi, 'LaunchSettings'),
  PrivacyEnabled: topic(BootrCoinLauncherAbi, 'PrivacyEnabled'),
  LaunchFeePaid: topic(BootrCoinLauncherAbi, 'LaunchFeePaid'),
  CoinImageUpdated: topic(BootrCoinLauncherAbi, 'CoinImageUpdated'),
  CoinMetadataUpdated: topic(BootrCoinLauncherAbi, 'CoinMetadataUpdated'),
  CoinMetadataLocked: topic(BootrCoinLauncherAbi, 'CoinMetadataLocked'),
  QuoteBlockedUpdated: topic(BootrCoinLauncherAbi, 'QuoteBlockedUpdated'),
  CoinDefaultsUpdated: topic(BootrCoinLauncherAbi, 'CoinDefaultsUpdated'),
  WrapperFactoryUpdated: topic(BootrCoinLauncherAbi, 'WrapperFactoryUpdated'),
  LaunchFeeUpdated: topic(BootrCoinLauncherAbi, 'LaunchFeeUpdated'),
  FeeSlotCreated: topic(LaunchHookAbi, 'FeeSlotCreated'),
  LaunchTaxConfigured: topic(LaunchFactoryAbi, 'LaunchTaxConfigured'),
  Launched: topic(LaunchFactoryAbi, 'Launched'),
  ExtraMetadataUpdated: topic(LaunchTokenAbi, 'ExtraMetadataUpdated'),
  DividendInitialized: topic(LaunchTokenAbi, 'DividendInitialized'),
  Initialize: topic(PoolManagerLaunchEventsAbi, 'Initialize'),
  ModifyLiquidity: topic(PoolManagerLaunchEventsAbi, 'ModifyLiquidity'),
} as const;
