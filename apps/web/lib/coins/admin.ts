/**
 * The admin console's side of coins without an agent (docs/design/private-launches.md): the reads and checks behind its
 * three panels. No React, no env: the panels pick mock or live data and send the writes.
 *
 * - Coin launcher (`BootrCoinLauncher`): owner and pending owner, `paused`, `coinDefaults()` with the bounds its
 *   `setCoinDefaults` enforces (`_checkTerms`), `minPlatformBps`, `launchFeeWei` under `MAX_LAUNCH_FEE_WEI`, the wrapper
 *   factory (private launches on or off) and the pairs blocked with `setQuoteBlocked`.
 * - Launch factory: owner, pending owner, price updater, `launchCreationEnabled`, `taxPolicy()`; the start-tick
 *   mirror's last run (from the supervisor's `/health`) and every pair whose start tick is further from the source
 *   factory's than the mirror's cap (read from both factories).
 * - Platform fees: who the platform's and the protocol's recipients are, which assets the fee escrow may hold for them,
 *   and the indexer's totals of what was credited to those shares and claimed.
 */
import { BaseError, ContractFunctionRevertedError, formatEther, isAddress, parseEther, zeroAddress, type Abi, type Address, type PublicClient } from 'viem';
import { LAUNCH_PAIRS, LAUNCH_PAIRS_SOURCE_FACTORY, type LaunchPair } from '@bootr/shared/launch-pairs';
import { coinLauncherAbi } from '../abi/coinLauncher.abi';
import { INCO_WRAPPER_FACTORY } from '../abi/incoPrivacy';
import { launchFactoryAdminAbi } from '../abi/launchAdmin';
import { launchFactoryAbi } from '../abi/launchSuite';
import { shortAddr } from '../format';
import { revertOf, type ClaimAsset } from './claims';
import { pairByAddress } from './pairs';
import { coinDefaultsFromTuple, taxPolicyFromTuple, type CoinDefaults, type TaxPolicy } from './settings';

export { INCO_WRAPPER_FACTORY };

/** The start-tick mirror's cap: the supervisor's `START_TICK_MIRROR_MAX_MOVE_TICKS` default (about 35%). */
export const START_TICK_CAP_TICKS = 3000;

type Client = Pick<PublicClient, 'multicall'>;
const nonZero = (a: Address): Address | null => (BigInt(a) === 0n ? null : a);

// ------------------------------------------------------------------ the coin launcher

export type CoinLauncherAdmin = {
  owner: Address;
  pendingOwner: Address | null;
  paused: boolean;
  defaults: CoinDefaults;
  minPlatformBps: number;
  launchFeeWei: bigint;
  /** `MAX_LAUNCH_FEE_WEI`: `setLaunchFee` refuses more. */
  maxLaunchFeeWei: bigint;
  /** Inco's wrapper factory while private launches are on; null while they are off. */
  wrapperFactory: Address | null;
  factory: Address;
  feeEscrow: Address;
  /** `MAX_REWARD_ROWS`, `MAX_LOCKED_SHARE_BPS`, `MAX_TAX_CEILING_BPS`: the fixed bounds of `coinDefaults`. */
  maxRewardRows: number;
  maxLockedShareBps: number;
  maxTaxCeilingBps: number;
};

/** Everything the panel shows of the launcher, in one multicall. Throws when any read fails. */
export async function readCoinLauncherAdmin(client: Client, launcher: Address): Promise<CoinLauncherAdmin> {
  const l = { address: launcher, abi: coinLauncherAbi } as const;
  const [owner, pendingOwner, paused, defaults, minPlatformBps, launchFeeWei, maxLaunchFeeWei, wrapperFactory, factory, feeEscrow, maxRewardRows, maxLockedShareBps, maxTaxCeilingBps] =
    await client.multicall({
      allowFailure: false,
      contracts: [
        { ...l, functionName: 'owner' },
        { ...l, functionName: 'pendingOwner' },
        { ...l, functionName: 'paused' },
        { ...l, functionName: 'coinDefaults' },
        { ...l, functionName: 'minPlatformBps' },
        { ...l, functionName: 'launchFeeWei' },
        { ...l, functionName: 'MAX_LAUNCH_FEE_WEI' },
        { ...l, functionName: 'wrapperFactory' },
        { ...l, functionName: 'factory' },
        { ...l, functionName: 'feeEscrow' },
        { ...l, functionName: 'MAX_REWARD_ROWS' },
        { ...l, functionName: 'MAX_LOCKED_SHARE_BPS' },
        { ...l, functionName: 'MAX_TAX_CEILING_BPS' },
      ],
    });
  return {
    owner,
    pendingOwner: nonZero(pendingOwner),
    paused,
    defaults: coinDefaultsFromTuple(defaults as readonly [number, Address, number, number, number]),
    minPlatformBps: Number(minPlatformBps),
    launchFeeWei,
    maxLaunchFeeWei,
    wrapperFactory: nonZero(wrapperFactory),
    factory,
    feeEscrow,
    maxRewardRows: Number(maxRewardRows),
    maxLockedShareBps: Number(maxLockedShareBps),
    maxTaxCeilingBps: Number(maxTaxCeilingBps),
  };
}

/**
 * The pairs of the list the launcher has blocked (`blockedQuote`), in list order, in one batched multicall. A read that
 * fails is counted in `unread` and treated as not blocked.
 */
export async function readBlockedPairs(client: Client, launcher: Address, pairs: readonly LaunchPair[] = LAUNCH_PAIRS): Promise<{ blocked: LaunchPair[]; unread: number }> {
  const results = await client.multicall({
    allowFailure: true,
    batchSize: 16_384,
    contracts: pairs.map((p) => ({ address: launcher, abi: coinLauncherAbi, functionName: 'blockedQuote', args: [p.address] }) as const),
  });
  return blockedFrom(pairs, results);
}

export function blockedFrom(pairs: readonly LaunchPair[], results: readonly ({ status: 'success'; result: unknown } | { status: 'failure'; error?: unknown })[]): { blocked: LaunchPair[]; unread: number } {
  let unread = 0;
  const blocked = pairs.filter((_, i) => {
    const r = results[i];
    if (r?.status !== 'success') {
      unread += 1;
      return false;
    }
    return r.result === true;
  });
  return { blocked, unread };
}

/** The defaults form: what the owner types (percent for the taxes, bps for the share). */
export type CoinDefaultsDraft = { platformShareBps: string; platformRecipient: string; minTaxPct: string; maxTaxPct: string; maxRewardRows: string };

/** A 1e6-based tax (10_000 = 1%) as the percent the form shows. */
const taxPct = (bps: number) => String(bps / 10_000);

export function coinDefaultsDraft(d: CoinDefaults): CoinDefaultsDraft {
  return { platformShareBps: String(d.platformShareBps), platformRecipient: d.platformRecipient, minTaxPct: taxPct(d.minTaxBps), maxTaxPct: taxPct(d.maxTaxBps), maxRewardRows: String(d.maxRewardRows) };
}

export type CoinDefaultsLimits = Pick<CoinLauncherAdmin, 'minPlatformBps' | 'maxLockedShareBps' | 'maxTaxCeilingBps' | 'maxRewardRows'>;

/**
 * The form checked as `setCoinDefaults` checks it (`_checkTerms`): a recipient that is not the zero address; a share of
 * at least 1 bps and the floor (`minPlatformBps`) and at most `MAX_LOCKED_SHARE_BPS`; a minimum tax above 0 and at most
 * the maximum, the maximum at most `MAX_TAX_CEILING_BPS`; 1 to `MAX_REWARD_ROWS` creator rows. `value` is what would be
 * sent, null while anything is wrong.
 */
export function checkCoinDefaults(draft: CoinDefaultsDraft, limits: CoinDefaultsLimits): { errors: string[]; value: CoinDefaults | null } {
  const errors: string[] = [];
  const whole = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN);
  const share = whole(draft.platformShareBps);
  const rows = whole(draft.maxRewardRows);
  const tax = (s: string) => (/^\d+(\.\d{1,4})?$/.test(s.trim()) ? Math.round(Number(s.trim()) * 10_000) : NaN);
  const minTax = tax(draft.minTaxPct);
  const maxTax = tax(draft.maxTaxPct);
  const recipient = draft.platformRecipient.trim();

  if (!isAddress(recipient, { strict: false })) errors.push('Platform recipient must be an address.');
  else if (BigInt(recipient) === 0n) errors.push('Platform recipient cannot be the zero address.');
  if (!Number.isInteger(share)) errors.push('Platform share must be a whole number of bps.');
  else if (share < Math.max(1, limits.minPlatformBps) || share > limits.maxLockedShareBps) errors.push(`Platform share must be ${Math.max(1, limits.minPlatformBps)} to ${limits.maxLockedShareBps} bps.`);
  if (Number.isNaN(minTax) || Number.isNaN(maxTax)) errors.push('Taxes must be percentages with at most four decimals.');
  else {
    if (minTax <= 0) errors.push('Min tax must be above 0%.');
    if (minTax > maxTax) errors.push('Min tax must not be above max tax.');
    if (maxTax > limits.maxTaxCeilingBps) errors.push(`Max tax must be at most ${limits.maxTaxCeilingBps / 10_000}%.`);
  }
  if (!Number.isInteger(rows) || rows < 1 || rows > limits.maxRewardRows) errors.push(`Creator rows must be 1 to ${limits.maxRewardRows}.`);
  if (errors.length) return { errors, value: null };
  return { errors, value: { platformShareBps: share, platformRecipient: recipient as Address, minTaxBps: minTax, maxTaxBps: maxTax, maxRewardRows: rows } };
}

export function coinDefaultsEqual(a: CoinDefaults, b: CoinDefaults): boolean {
  return a.platformShareBps === b.platformShareBps && a.platformRecipient.toLowerCase() === b.platformRecipient.toLowerCase() && a.minTaxBps === b.minTaxBps && a.maxTaxBps === b.maxTaxBps && a.maxRewardRows === b.maxRewardRows;
}

/** The launch fee field: an ETH amount at most `max` (`MAX_LAUNCH_FEE_WEI`). The wei to send, or the problem. */
export function checkLaunchFee(value: string, max: bigint): { wei: bigint } | { error: string } {
  if (!/^\d+(\.\d{0,18})?$/.test(value.trim())) return { error: 'The fee must be an ETH amount.' };
  const wei = parseEther(value.trim());
  if (wei > max) return { error: `The fee must be at most ${formatEther(max)} ETH.` };
  return { wei };
}

/** Private launches: off (no wrapper factory), on through Inco's, or on through another address. */
export function privateLaunchesState(wrapperFactory: Address | null): 'off' | 'inco' | 'other' {
  if (!wrapperFactory) return 'off';
  return wrapperFactory.toLowerCase() === INCO_WRAPPER_FACTORY.toLowerCase() ? 'inco' : 'other';
}

// ------------------------------------------------------------------ the launch factory

export type LaunchFactoryAdmin = {
  owner: Address;
  pendingOwner: Address | null;
  priceUpdater: Address | null;
  launchesEnabled: boolean;
  policy: TaxPolicy;
  tickSpacing: number;
};

export async function readLaunchFactoryAdmin(client: Client, factory: Address): Promise<LaunchFactoryAdmin> {
  const f = { address: factory, abi: launchFactoryAdminAbi } as const;
  const [owner, pendingOwner, priceUpdater, launchesEnabled, tickSpacing, policy] = await client.multicall({
    allowFailure: false,
    contracts: [
      { ...f, functionName: 'owner' },
      { ...f, functionName: 'pendingOwner' },
      { ...f, functionName: 'priceUpdater' },
      { ...f, functionName: 'launchCreationEnabled' },
      { ...f, functionName: 'tickSpacing' },
      { address: factory, abi: launchFactoryAbi, functionName: 'taxPolicy' },
    ],
  });
  return {
    owner,
    pendingOwner: nonZero(pendingOwner),
    priceUpdater: nonZero(priceUpdater),
    launchesEnabled,
    tickSpacing: Number(tickSpacing),
    policy: taxPolicyFromTuple(policy as Parameters<typeof taxPolicyFromTuple>[0]),
  };
}

// ------------------------------------------------------------------ the start-tick mirror

/** The supervisor's `/health` `startTicks`: the mirror's last run (apps/supervisor/src/start-ticks.ts `StartTickReport`). */
export type StartTickHealth = {
  at: string;
  ran: boolean;
  dryRun: boolean;
  tracked: number;
  equal: number;
  planned: number;
  updated: number;
  capped: number;
  misaligned: number;
  unlisted: number;
  failure: 'reads' | 'not_authorised' | 'simulation' | 'send' | 'receipt' | null;
  sourceQuietDays: number | null;
};

const FAILURES = ['reads', 'not_authorised', 'simulation', 'send', 'receipt'] as const;

/** `startTicks` of a `/health` answer, checked field by field; null for anything else (off, before its first run, a bad answer). */
export function startTickHealthFrom(health: unknown): StartTickHealth | null {
  const s = (health as { startTicks?: unknown } | null)?.startTicks as Record<string, unknown> | null | undefined;
  if (!s || typeof s !== 'object') return null;
  const count = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
  const at = typeof s.at === 'string' && Number.isFinite(Date.parse(s.at)) ? s.at : null;
  const n = { tracked: count(s.tracked), equal: count(s.equal), planned: count(s.planned), updated: count(s.updated), capped: count(s.capped), misaligned: count(s.misaligned), unlisted: count(s.unlisted) };
  if (!at || typeof s.ran !== 'boolean' || Object.values(n).some((v) => v === null)) return null;
  const failure = FAILURES.find((f) => f === s.failure) ?? null;
  const quiet = typeof s.sourceQuietDays === 'number' && Number.isFinite(s.sourceQuietDays) && s.sourceQuietDays >= 0 ? s.sourceQuietDays : null;
  return { at, ran: s.ran, dryRun: s.dryRun === true, ...(n as Record<keyof typeof n, number>), failure, sourceQuietDays: quiet };
}

const FAILURE_WORDS: Record<NonNullable<StartTickHealth['failure']>, string> = {
  reads: 'could not read the factories',
  not_authorised: 'the admin wallet is neither the factory’s owner nor its price updater',
  simulation: 'a batch was refused in simulation',
  send: 'a batch could not be sent',
  receipt: 'a batch reverted or was not confirmed',
};

export type MirrorStatus = { tone: 'ok' | 'warn' | 'off'; headline: string; facts: { label: string; value: string }[] };

/** The mirror's last run in the panel's words. `nowMs` dates it; `reachable` false: the supervisor did not answer. */
export function mirrorStatus(h: StartTickHealth | null, nowMs: number, reachable = true): MirrorStatus {
  if (!reachable) return { tone: 'warn', headline: 'The supervisor did not answer, so the mirror’s last run is unknown.', facts: [] };
  if (!h) return { tone: 'off', headline: 'The start-tick mirror is off or has not run since the supervisor started.', facts: [] };
  const minutes = Math.max(0, Math.round((nowMs - Date.parse(h.at)) / 60_000));
  const when = minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
  if (!h.ran) return { tone: 'warn', headline: `Last run ${when} did not get to compare: ${h.failure ? FAILURE_WORDS[h.failure] : 'it is not configured or could not read'}.`, facts: [] };
  const quiet = h.sourceQuietDays == null ? 'not seen yet' : h.sourceQuietDays === 0 ? 'today' : `${h.sourceQuietDays} day${h.sourceQuietDays === 1 ? '' : 's'} ago`;
  const facts = [
    { label: 'Pairs compared', value: `${h.tracked} (${h.equal} already equal)` },
    { label: h.dryRun ? 'Updates planned (dry run, none sent)' : 'Updates sent', value: h.dryRun ? String(h.planned) : `${h.updated} of ${h.planned}` },
    { label: 'Skipped, over the cap', value: String(h.capped) },
    { label: 'Skipped, off the tick grid', value: String(h.misaligned) },
    { label: 'Unlisted on the source', value: String(h.unlisted) },
    { label: 'Last change seen on the source', value: quiet },
  ];
  const warn = h.failure !== null || h.capped > 0 || h.misaligned > 0 || h.unlisted > 0 || (!h.dryRun && h.updated < h.planned);
  const headline = h.failure ? `Last run ${when}: ${FAILURE_WORDS[h.failure]}.` : `Last run ${when}${h.dryRun ? ', dry run' : ''}.`;
  return { tone: warn ? 'warn' : 'ok', headline, facts };
}

export type StartTickGap = { pair: LaunchPair; ours: number; source: number; move: number };

type Read = { status: 'success'; result: unknown } | { status: 'failure'; error?: unknown };

/**
 * The pairs registered on both factories whose start ticks are more than `cap` apart (the ones the mirror skips), the
 * furthest first. `ours` and `source` are `quoteConfig(pair)` reads in the order of `pairs`; a failed read compares
 * nothing and is counted in `unread`.
 */
export function startTickGaps(pairs: readonly LaunchPair[], ours: readonly Read[], source: readonly Read[], cap = START_TICK_CAP_TICKS): { gaps: StartTickGap[]; compared: number; differing: number; unread: number } {
  const gaps: StartTickGap[] = [];
  let compared = 0;
  let differing = 0;
  let unread = 0;
  pairs.forEach((pair, i) => {
    const a = ours[i];
    const b = source[i];
    if (a?.status !== 'success' || b?.status !== 'success') {
      unread += 1;
      return;
    }
    const [mineOn, , mine] = a.result as readonly [boolean, number, number];
    const [theirsOn, , theirs] = b.result as readonly [boolean, number, number];
    if (!mineOn || !theirsOn) return;
    compared += 1;
    const move = Math.abs(Number(theirs) - Number(mine));
    if (move === 0) return;
    differing += 1;
    if (move > cap) gaps.push({ pair, ours: Number(mine), source: Number(theirs), move });
  });
  gaps.sort((x, y) => y.move - x.move);
  return { gaps, compared, differing, unread };
}

/** Both factories' `quoteConfig` of every listed pair, then `startTickGaps`. */
export async function readStartTickGaps(client: Client, factory: Address, opts: { source?: Address; pairs?: readonly LaunchPair[]; cap?: number } = {}) {
  const pairs = opts.pairs ?? LAUNCH_PAIRS;
  const read = (address: Address) =>
    client.multicall({ allowFailure: true, batchSize: 16_384, contracts: pairs.map((p) => ({ address, abi: launchFactoryAbi, functionName: 'quoteConfig', args: [p.address] }) as const) });
  const [ours, source] = await Promise.all([read(factory), read(opts.source ?? LAUNCH_PAIRS_SOURCE_FACTORY)]);
  return startTickGaps(pairs, ours as readonly Read[], source as readonly Read[], opts.cap);
}

// ------------------------------------------------------------------ platform fees

/** One `coinFeeBalance` row of the indexer: a recipient's credits of one kind, in one asset, from one coin (raw amounts as strings). */
export type CoinFeeBalanceRow = {
  recipient: Address;
  asset: Address;
  coin: Address;
  kind: string;
  credited: string;
  claimed: string;
  outstanding: string;
  creditedUsd: number;
  claimedUsd: number;
};

/** The kinds that are the platform's share, and the ones that reach the factory's protocol recipient. */
export const PLATFORM_FEE_KINDS = ['platform'] as const;
export const PROTOCOL_FEE_KINDS = ['protocol', 'antiSnipe', 'dividendRedirected'] as const;
export const SHARE_KINDS: readonly string[] = [...PLATFORM_FEE_KINDS, ...PROTOCOL_FEE_KINDS];

export type ShareTotals = { platformCreditedUsd: number; platformClaimedUsd: number; protocolCreditedUsd: number; protocolClaimedUsd: number; coins: number };

/** The indexer's dollar totals of the two shares (only ETH and USDC pairs carry dollars). */
export function shareTotals(rows: readonly CoinFeeBalanceRow[]): ShareTotals {
  const t: ShareTotals = { platformCreditedUsd: 0, platformClaimedUsd: 0, protocolCreditedUsd: 0, protocolClaimedUsd: 0, coins: 0 };
  const coins = new Set<string>();
  for (const r of rows) {
    const platform = (PLATFORM_FEE_KINDS as readonly string[]).includes(r.kind);
    const protocol = (PROTOCOL_FEE_KINDS as readonly string[]).includes(r.kind);
    if (!platform && !protocol) continue;
    coins.add(r.coin.toLowerCase());
    if (platform) {
      t.platformCreditedUsd += r.creditedUsd;
      t.platformClaimedUsd += r.claimedUsd;
    } else {
      t.protocolCreditedUsd += r.creditedUsd;
      t.protocolClaimedUsd += r.claimedUsd;
    }
  }
  t.coins = coins.size;
  return t;
}

export type ShareRole = 'platform' | 'protocol';
export type ShareRecipient = { address: Address; roles: ShareRole[]; current: boolean };

/**
 * Who may have a balance of the two shares in the escrow: the launcher's platform recipient and the factory's protocol
 * recipient as they are now, then any earlier one the indexer has credited (a coin keeps the recipients it launched
 * with). One entry per address, with every role it has held.
 */
export function shareRecipients(platform: Address | null, protocol: Address | null, rows: readonly CoinFeeBalanceRow[]): ShareRecipient[] {
  const out = new Map<string, ShareRecipient>();
  const add = (address: Address, role: ShareRole, current: boolean) => {
    const k = address.toLowerCase();
    const e = out.get(k) ?? { address, roles: [], current: false };
    if (!e.roles.includes(role)) e.roles.push(role);
    e.current ||= current;
    out.set(k, e);
  };
  if (platform) add(platform, 'platform', true);
  if (protocol) add(protocol, 'protocol', true);
  for (const r of rows) {
    if ((PLATFORM_FEE_KINDS as readonly string[]).includes(r.kind)) add(r.recipient, 'platform', false);
    else if ((PROTOCOL_FEE_KINDS as readonly string[]).includes(r.kind)) add(r.recipient, 'protocol', false);
  }
  return [...out.values()];
}

/** The assets to read for those recipients: ETH and USDC always, then every other paired asset the indexer has seen credited, in list order. */
export function shareAssets(rows: readonly CoinFeeBalanceRow[]): ClaimAsset[] {
  const seen = new Set<string>([zeroAddress, LAUNCH_PAIRS[1]!.address.toLowerCase()]);
  for (const r of rows) seen.add(r.asset.toLowerCase());
  const listed = LAUNCH_PAIRS.filter((p) => seen.has(p.address.toLowerCase()));
  const unlisted = [...seen].filter((a) => !pairByAddress(a));
  return [
    ...listed.map((p) => ({ currency: p.address, symbol: p.symbol, decimals: p.decimals, side: 'paired' as const })),
    // An asset off the list (a coin of the burn share would be one): shown by address, in 18 decimals.
    ...unlisted.map((a) => ({ currency: a as Address, symbol: shortAddr(a, 6, 4), decimals: 18, side: 'coin' as const })),
  ];
}

// ------------------------------------------------------------------ the owner's writes

const OWNER_ERRORS: Abi = [...coinLauncherAbi.filter((e) => e.type === 'error'), ...launchFactoryAdminAbi.filter((e) => e.type === 'error')];
const NOTHING = 'Nothing was sent.';

const OWNER_PROBLEMS: Record<string, string> = {
  OwnableUnauthorizedAccount: 'The connected wallet may not send this: connect the owner’s wallet (to accept ownership, the pending owner’s).',
  InvalidPlatformShare: 'The platform share is outside its limits: at least 1 bps and the floor, at most 5000 bps.',
  InvalidMinPlatformBps: 'The floor under the platform share is outside its limits.',
  InvalidTaxBounds: 'The tax range is not valid: the minimum above 0 and at most the maximum, the maximum at most 10%.',
  InvalidRewardRowLimit: 'The number of creator rows is outside 1 to 6.',
  ZeroAddress: 'An address in this change is the zero address.',
  LaunchFeeTooHigh: 'The launch fee is above the launcher’s ceiling.',
  WrapperFactoryNotContract: 'That wrapper factory address has no contract on this chain.',
  EnforcedPause: 'The launcher is already paused.',
  ExpectedPause: 'The launcher is not paused.',
  RenounceDisabled: 'The launcher always keeps an owner.',
  OwnableInvalidOwner: 'That address cannot be the owner.',
};

/** An owner write's revert in plain words, for the console's toasts. Null for anything that is not a revert. */
export function ownerWriteProblem(err: unknown): string | null {
  const r = revertOf(err, OWNER_ERRORS);
  if (r) return `${OWNER_PROBLEMS[r.errorName] ?? `The contract refuses this (${r.errorName}).`} ${NOTHING}`;
  if (err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError)) return `The transaction would revert. ${NOTHING}`;
  return null;
}
