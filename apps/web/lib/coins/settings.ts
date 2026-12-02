/**
 * The token settings of a coin without an agent, as `BootrCoinLauncher.launch(CoinParams, TokenSettings)` takes them
 * (packages/contracts/src/BootrCoinLauncher.sol, BootrLaunchBase.sol). No React, no wagmi, no env.
 *
 * The form's pieces are the agent form's (`lib/token-settings.ts`: the input in percent, the arithmetic of creator
 * funds and reward rows, the dev buy's minimum). What differs lives here:
 *
 * - the bounds are the launcher's `coinDefaults()` and the factory's `taxPolicy()`, both read live: no agent share, and
 *   the platform's locked share is whatever the chain says, never a constant;
 * - the paired asset is any pair of the list the chain still offers (`lib/coins/pairs.ts`), named by address;
 * - `TokenSettings` carries the creator's privacy choice, and `expectedAgentShareBps` is always 0.
 *
 * The tax a trader pays is split twice. The protocol fee comes out first (`policy`: a share of the tax, never under a
 * floor nor over a ceiling of the trade). The rest, "the pool", is shared: the platform's locked share, then the
 * creator's choice between creator funds, holder dividends and the burn; creator funds are paid to the reward rows.
 */
import { getAddress, isAddress, type Address } from 'viem';
import {
  allocatedPct,
  creatorFundsPct,
  MIN_DIVIDEND_HOLDING,
  shortPct,
  V5_STRING_CAPS,
  V5_SUPPLY,
  utf8Bytes,
  type SettingsProblem,
  type TokenSettingsInput,
  type V5Bounds,
} from '../token-settings';
import { pairByAddress, pairOffered, type PairStates } from './pairs';

// ------------------------------------------------------------------ the chain's terms

/** `coinDefaults()`: the launcher's own numbers for future launches. */
export type CoinDefaults = {
  /** The platform's locked share of the pool left after the protocol fee, bps. */
  platformShareBps: number;
  platformRecipient: Address;
  /** Each side's tax, 1e6-based (10_000 = 1%). */
  minTaxBps: number;
  maxTaxBps: number;
  /** Creator rows: the creator's own plus the extra ones (at most six). */
  maxRewardRows: number;
};

/** `coinDefaults()` as viem returns it (a positional tuple). */
export function coinDefaultsFromTuple(t: readonly [number, Address, number, number, number]): CoinDefaults {
  return { platformShareBps: t[0], platformRecipient: t[1], minTaxBps: t[2], maxTaxBps: t[3], maxRewardRows: t[4] };
}

/** The factory's `taxPolicy()`, in the web's units: taxes 1e6-based, the protocol fee in percent of a trade. */
export type TaxPolicy = {
  minBuyTaxBps: number;
  maxBuyTaxBps: number;
  minSellTaxBps: number;
  maxSellTaxBps: number;
  /** The protocol's share of the tax (0.1 = 10%), and its floor and ceiling in percent of the trade. */
  protocolTaxShare: number;
  minProtocolPct: number;
  maxProtocolPct: number;
  protocolRecipient: Address;
  /** The first buys' total fee starts here (percent) and falls to the tax over this many seconds. */
  antiSnipeStartPct: number;
  antiSnipeSeconds: number;
  /** The least holding a creator may require for dividends, in whole coins. */
  minDividendHolding: number;
};

type PolicyTuple = {
  taxFeeBounds: { minimumBuyTaxRate: number; maximumBuyTaxRate: number; minimumSellTaxRate: number; maximumSellTaxRate: number };
  protocolFeeConfiguration: { protocolTaxShare: number; minimumProtocolFeeRate: number; maximumProtocolFeeRate: number; protocolFeeRecipient: Address };
  antiSnipeConfiguration: { startTotalFeeRate: number; windowSeconds: number };
  minimumDividendHoldingRequirement: bigint;
};

/** The factory's 1e8 scale (`PERCENTAGE_SCALE`: 100_000_000 = 100%) into the units above. */
export function taxPolicyFromTuple(p: PolicyTuple): TaxPolicy {
  const pct = (rate: number) => rate / 1_000_000;
  return {
    minBuyTaxBps: Math.round(p.taxFeeBounds.minimumBuyTaxRate / 100),
    maxBuyTaxBps: Math.round(p.taxFeeBounds.maximumBuyTaxRate / 100),
    minSellTaxBps: Math.round(p.taxFeeBounds.minimumSellTaxRate / 100),
    maxSellTaxBps: Math.round(p.taxFeeBounds.maximumSellTaxRate / 100),
    protocolTaxShare: p.protocolFeeConfiguration.protocolTaxShare / 100_000_000,
    minProtocolPct: pct(p.protocolFeeConfiguration.minimumProtocolFeeRate),
    maxProtocolPct: pct(p.protocolFeeConfiguration.maximumProtocolFeeRate),
    protocolRecipient: p.protocolFeeConfiguration.protocolFeeRecipient,
    antiSnipeStartPct: pct(p.antiSnipeConfiguration.startTotalFeeRate),
    antiSnipeSeconds: p.antiSnipeConfiguration.windowSeconds,
    minDividendHolding: Number(p.minimumDividendHoldingRequirement / 10n ** 18n),
  };
}

/**
 * The bounds the form checks a launch against, in the shape the shared settings pieces read (`V5Bounds`): the tax range
 * both the launcher and the factory accept on both sides, no agent share, the platform's share as on chain.
 */
export function coinBounds(d: CoinDefaults, policy: TaxPolicy): V5Bounds {
  return {
    minTaxBps: Math.max(d.minTaxBps, policy.minBuyTaxBps, policy.minSellTaxBps),
    maxTaxBps: Math.min(d.maxTaxBps, policy.maxBuyTaxBps, policy.maxSellTaxBps),
    agentShareBps: 0,
    platformShareBps: d.platformShareBps,
    maxRewardRows: d.maxRewardRows,
  };
}

// ------------------------------------------------------------------ the input

/** What the creator sets: the shared settings in percent, the pair by address (the zero address is ETH), and privacy. */
export type CoinSettingsInput = Omit<TokenSettingsInput, 'pairedAsset'> & { pair: Address; privacy: boolean };

const round2 = (n: number) => Math.round(n * 100) / 100;
const pctText = (n: number) => `${round2(n)}%`;
/** True for a percent with at most two decimals. */
const twoDecimals = (n: number) => Number.isFinite(n) && n >= 0 && Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;

/**
 * Every problem with a settings input, in field order; empty means `launch(p, s)` passes the launcher's own rules on the
 * settings (`_slotWeights`: `QuoteBlocked`, `QuoteNotRegistered`, `TaxOutOfBounds`, `SharesExceedPool`,
 * `DividendHoldingMismatch`, `InvalidRewardCount`, the row checks). `states` is what the chain said about the pairs.
 */
export function coinSettingsProblems(s: CoinSettingsInput, b: V5Bounds, policy: Pick<TaxPolicy, 'minDividendHolding'>, states?: PairStates | null): SettingsProblem[] {
  const out: SettingsProblem[] = [];
  const pair = pairByAddress(s.pair);
  if (!pair) out.push({ field: 'pair', message: 'Pick what the coin trades against.' });
  else if (!pairOffered(pair, states)) out.push({ field: 'pair', message: `${pair.symbol} is not open for new coins right now. Pick another pair.` });
  const minTax = b.minTaxBps / 10_000;
  const maxTax = b.maxTaxBps / 10_000;
  for (const [field, label, v] of [
    ['buyTaxPct', 'Buy tax', s.buyTaxPct],
    ['sellTaxPct', 'Sell tax', s.sellTaxPct],
  ] as const) {
    if (!twoDecimals(v) || v < minTax || v > maxTax) out.push({ field, message: `${label} must be ${pctText(minTax)} to ${pctText(maxTax)}, in steps of 0.01%.` });
  }
  const room = (10_000 - b.platformShareBps) / 100;
  for (const [field, label, v] of [
    ['burnPct', 'Burn allocation', s.burnPct],
    ['dividendsPct', 'Holder dividends', s.dividendsPct],
  ] as const) {
    if (!twoDecimals(v) || v > room) out.push({ field, message: `${label} must be 0% to ${pctText(room)} of the tax pool, in steps of 0.01%.` });
  }
  const funds = creatorFundsPct(s, b);
  if (funds < 0) {
    out.push({ field: 'burnPct', message: `Burn allocation and holder dividends add up to ${pctText(s.burnPct + s.dividendsPct)}: together they can take at most ${pctText(room)}, what the platform’s ${pctText(b.platformShareBps / 100)} leaves.` });
  }
  if (s.dividendsPct > 0) {
    const h = s.minDividendHolding;
    const least = Math.max(policy.minDividendHolding, 1);
    if (!Number.isInteger(h) || h < least || h > V5_SUPPLY) {
      out.push({ field: 'minDividendHolding', message: `The minimum holding must be a whole number of coins from ${least.toLocaleString('en-US')} to ${V5_SUPPLY.toLocaleString('en-US')}.` });
    }
  }
  if (funds > 0) {
    if (s.rewards.length < 1 || s.rewards.length > b.maxRewardRows) {
      out.push({ field: 'rewards', message: `Creator funds need 1 to ${b.maxRewardRows} recipients: you first, then up to ${b.maxRewardRows - 1} more.` });
    }
    s.rewards.forEach((r, i) => {
      if (!isAddress(r.recipient, { strict: false }) || BigInt(r.recipient) === 0n) out.push({ field: `rewards.${i}.recipient`, message: `Row ${i + 1}: the recipient must be a wallet address.` });
      if (!isAddress(r.admin, { strict: false }) || BigInt(r.admin) === 0n) out.push({ field: `rewards.${i}.admin`, message: `Row ${i + 1}: the admin must be a wallet address.` });
      if (!twoDecimals(r.pct) || r.pct <= 0 || r.pct > 100) out.push({ field: `rewards.${i}.pct`, message: `Row ${i + 1}: the reward must be above 0% and at most 100%, in steps of 0.01%.` });
    });
    const total = allocatedPct(s.rewards);
    if (s.rewards.length > 0 && total !== 100) out.push({ field: 'rewards', message: `Allocated: ${total}/100%. The rows must add up to exactly 100%.` });
  }
  return out;
}

// ------------------------------------------------------------------ the contract structs

/**
 * The creator's pins, the last five fields of `TokenSettings`: what the creator read before signing. `launch` reverts
 * `MinDevBuyOutRequired` without a minimum on a dev buy, `StaleConfig` when the factory's `configVersion()` moved,
 * `LaunchFeeAboveMax` when the launch fee is now higher, and `LockedSharesChanged` when `coinDefaults()` moved the
 * platform's share. This launcher has no agent share: `expectedAgentShareBps` is 0, always.
 */
export type CoinPins = {
  /** The least coins (raw, 18 decimals) the dev buy must deliver; > 0 with a dev buy, 0 without. */
  minDevBuyOut: bigint;
  expectedConfigVersion: bigint;
  maxLaunchFeeWei: bigint;
  expectedAgentShareBps: 0;
  expectedPlatformShareBps: number;
};

/** The pins from the numbers the form showed; `minDevBuyOut` comes from the dev buy's quote (0 without one). */
export function coinPins(shown: { configVersion: bigint; launchFeeWei: bigint; platformShareBps: number }, minDevBuyOut: bigint): CoinPins {
  return { minDevBuyOut, expectedConfigVersion: shown.configVersion, maxLaunchFeeWei: shown.launchFeeWei, expectedAgentShareBps: 0, expectedPlatformShareBps: shown.platformShareBps };
}

/** Pins for the views only (`previewSlotWeights`, `tokenInitCodeHash`, `predictToken`), which do not read them. */
export function coinViewPins(platformShareBps: number): CoinPins {
  return { minDevBuyOut: 0n, expectedConfigVersion: 0n, maxLaunchFeeWei: 0n, expectedAgentShareBps: 0, expectedPlatformShareBps: platformShareBps };
}

/** The launcher's `TokenSettings` struct, field for field. */
export type CoinTokenSettings = {
  quoteToken: Address;
  buyTaxBps: number;
  sellTaxBps: number;
  burnBps: number;
  dividendBps: number;
  minDividendHolding: bigint;
  rewards: { recipient: Address; admin: Address; bps: number }[];
  antiSnipe: boolean;
  metadataEditable: boolean;
  privacy: boolean;
  contractURI: string;
} & CoinPins;

/** A checked input into `TokenSettings` (call `coinSettingsProblems` first), with the creator's pins. */
export function toCoinTokenSettings(s: CoinSettingsInput, contractURI: string, b: V5Bounds, pins: CoinPins): CoinTokenSettings {
  const funds = s.rewards.length > 0 && creatorFundsPct(s, b) > 0;
  return {
    quoteToken: getAddress(s.pair),
    buyTaxBps: Math.round(s.buyTaxPct * 10_000),
    sellTaxBps: Math.round(s.sellTaxPct * 10_000),
    burnBps: Math.round(s.burnPct * 100),
    dividendBps: Math.round(s.dividendsPct * 100),
    minDividendHolding: s.dividendsPct > 0 ? BigInt(s.minDividendHolding) * 10n ** 18n : 0n,
    rewards: funds ? s.rewards.map((r) => ({ recipient: getAddress(r.recipient), admin: getAddress(r.admin), bps: Math.round(r.pct * 100) })) : [],
    antiSnipe: s.sniperTax,
    metadataEditable: s.editableMetadata,
    privacy: s.privacy,
    contractURI,
    ...pins,
  };
}

/** The launcher's `CoinParams` struct. At most one of the two dev buys is above zero. */
export type CoinParams = {
  name: string;
  symbol: string;
  image: string;
  /** The coin's metadata JSON (description and links). */
  metadata: string;
  context: string;
  /** Mined so that the coin's address ends in the factory's suffix. */
  salt: `0x${string}`;
  /** A dev buy paid in ETH, sent with the call. */
  devBuyWei: bigint;
  /** A dev buy paid in the paired token, pulled from the creator (who approves the launcher for it). */
  devBuyQuote: bigint;
};

/** How the creator funds a dev buy: none, ETH, or the coin's own paired token. */
export type DevBuyFunding = { kind: 'none' } | { kind: 'eth'; wei: bigint } | { kind: 'paired'; amount: bigint };

export function devBuyFields(buy: DevBuyFunding): Pick<CoinParams, 'devBuyWei' | 'devBuyQuote'> {
  return { devBuyWei: buy.kind === 'eth' ? buy.wei : 0n, devBuyQuote: buy.kind === 'paired' ? buy.amount : 0n };
}

/**
 * What the creator can fund a dev buy with for this pair, as the launcher's `_checkLaunch` allows: ETH on an ETH pool;
 * on any other pool the paired token itself, and ETH as well when the owner has set the route for that pair
 * (`devBuyRoute(pair).pool` not zero).
 */
export function devBuyChoices(pair: Address, hasEthRoute: boolean): ('eth' | 'paired')[] {
  if (BigInt(pair) === 0n) return ['eth'];
  return hasEthRoute ? ['paired', 'eth'] : ['paired'];
}

// ------------------------------------------------------------------ the launch strings

export type CoinLaunchStrings = { name: string; symbol: string; image: string; metadata: string; context: string; contractURI: string };

const STRING_FIELDS: { field: keyof CoinLaunchStrings; cap: number; label: string }[] = [
  { field: 'name', cap: V5_STRING_CAPS.name, label: 'The name' },
  { field: 'symbol', cap: V5_STRING_CAPS.symbol, label: 'The ticker' },
  { field: 'image', cap: V5_STRING_CAPS.uri, label: 'The image URL' },
  { field: 'metadata', cap: V5_STRING_CAPS.metadata, label: 'The description and links' },
  { field: 'context', cap: V5_STRING_CAPS.context, label: 'The launch context' },
  { field: 'contractURI', cap: V5_STRING_CAPS.uri, label: 'The contract URI' },
];

/**
 * Every launch string over the launcher's byte cap (`MAX_*_BYTES`: the same numbers as the agent launcher's, read from
 * `V5_STRING_CAPS`), with the words `StringTooLong` gets mapped to; empty means `launch` passes `_checkStrings`.
 */
export function coinStringProblems(p: CoinLaunchStrings): SettingsProblem[] {
  const out: SettingsProblem[] = [];
  for (const { field, cap, label } of STRING_FIELDS) {
    const n = utf8Bytes(p[field]);
    if (n > cap) out.push({ field, message: `${label} ${field === 'metadata' ? 'are' : 'is'} ${n.toLocaleString('en-US')} bytes; the launcher takes at most ${cap.toLocaleString('en-US')}. Shorten ${field === 'metadata' ? 'them' : 'it'}${field === 'name' || field === 'metadata' ? ' (an emoji or accented letter counts as several bytes)' : ''}.` });
  }
  return out;
}

// ------------------------------------------------------------------ per-trade arithmetic

/** The protocol fee of one trade, in percent of the trade: a share of the tax inside its floor and ceiling, never above the tax. */
export function protocolFeePct(taxPct: number, policy: Pick<TaxPolicy, 'protocolTaxShare' | 'minProtocolPct' | 'maxProtocolPct'>): number {
  if (!(taxPct > 0)) return 0;
  return Math.min(Math.max(taxPct * policy.protocolTaxShare, policy.minProtocolPct), policy.maxProtocolPct, taxPct);
}

/** Where one trade's tax goes, each in percent of the trade. */
export type CoinTradeSplit = { tax: number; protocol: number; platform: number; creatorFunds: number; dividends: number; burn: number };

/** `shares` are bps of the pool left after the protocol fee. */
export function coinTradeSplit(
  taxPct: number,
  shares: { platformBps: number; burnBps: number; dividendBps: number },
  policy: Pick<TaxPolicy, 'protocolTaxShare' | 'minProtocolPct' | 'maxProtocolPct'>,
): CoinTradeSplit {
  const protocol = protocolFeePct(taxPct, policy);
  const pool = taxPct - protocol;
  const of = (bps: number) => (pool * bps) / 10_000;
  const creatorFundsBps = Math.max(0, 10_000 - shares.platformBps - shares.burnBps - shares.dividendBps);
  return { tax: taxPct, protocol, platform: of(shares.platformBps), creatorFunds: of(creatorFundsBps), dividends: of(shares.dividendBps), burn: of(shares.burnBps) };
}

/**
 * The form's footer: "Per trade: 0.5% protocol fee · 0.3% platform · 0.7% creator funds", with holder dividends and the
 * burn when chosen. One line per side when the buy and sell taxes differ.
 */
export function coinPerTradeLines(
  s: Pick<CoinSettingsInput, 'buyTaxPct' | 'sellTaxPct' | 'burnPct' | 'dividendsPct'>,
  b: Pick<V5Bounds, 'platformShareBps'>,
  policy: Pick<TaxPolicy, 'protocolTaxShare' | 'minProtocolPct' | 'maxProtocolPct'>,
): string[] {
  const shares = { platformBps: b.platformShareBps, burnBps: Math.round(s.burnPct * 100), dividendBps: Math.round(s.dividendsPct * 100) };
  const line = (taxPct: number) => {
    const t = coinTradeSplit(taxPct, shares, policy);
    const parts = [`${shortPct(t.protocol)} protocol fee`, `${shortPct(t.platform)} platform`];
    if (t.creatorFunds > 0) parts.push(`${shortPct(t.creatorFunds)} creator funds`);
    if (t.dividends > 0) parts.push(`${shortPct(t.dividends)} holder dividends`);
    if (t.burn > 0) parts.push(`${shortPct(t.burn)} burn`);
    return parts.join(' · ');
  };
  if (s.buyTaxPct === s.sellTaxPct) return [`Per trade: ${line(s.buyTaxPct)}`];
  return [`Per buy: ${line(s.buyTaxPct)}`, `Per sell: ${line(s.sellTaxPct)}`];
}

export { MIN_DIVIDEND_HOLDING };
