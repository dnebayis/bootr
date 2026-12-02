/**
 * The reverts of a launch (or a later edit, or switching privacy on) of a coin without an agent, in plain words: every
 * custom error of `BootrCoinLauncher` (lib/abi/coinLauncher.abi.ts) and the factory's own, which reach the creator
 * through the launcher (lib/abi/launchSuite.ts). `reread` says the numbers the creator was shown are stale: the form
 * reads them again and the creator presses Launch again. No React, no env.
 */
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, type Hex } from 'viem';
import { coinLauncherAbi } from '../abi/coinLauncher.abi';
import { launchFactoryAbi } from '../abi/launchSuite';

/** Every error a launch or an edit can revert with: the launcher's own first, then the factory's. */
export const coinLaunchErrorsAbi = [...coinLauncherAbi.filter((e) => e.type === 'error'), ...launchFactoryAbi.filter((e) => e.type === 'error')];

export type CoinLaunchProblem = {
  /** The revert's name, or `reverted` for one this file does not know. */
  code: string;
  message: string;
  /** True when the numbers the creator signed for are stale: read them again and ask the creator again. */
  reread: boolean;
  /** For `StringTooLong`: the field the launcher names (`name`, `metadata`, …). */
  field?: string;
};

/** The revert's name and arguments, from a viem error (any depth) or raw revert data. */
export function coinRevertOf(err: unknown): { errorName: string; args: readonly unknown[] } | null {
  let raw: Hex | undefined;
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (reverted?.data?.errorName && (reverted.data.errorName === 'Error' || coinLaunchErrorsAbi.some((e) => e.name === reverted.data!.errorName))) {
      return { errorName: reverted.data.errorName, args: reverted.data.args ?? [] };
    }
    raw = reverted?.raw ?? ((err.walk((e) => typeof (e as { data?: unknown }).data === 'string') as { data?: Hex } | null)?.data as Hex | undefined);
  } else if (typeof err === 'string' && err.startsWith('0x')) {
    raw = err as Hex;
  }
  if (!raw || raw.length < 10) return null;
  try {
    const d = decodeErrorResult({ abi: coinLaunchErrorsAbi, data: raw });
    return { errorName: d.errorName, args: (d.args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

const STRING_WORDS: Record<string, string> = {
  name: 'The name',
  symbol: 'The ticker',
  image: 'The image URL',
  contractURI: 'The contract URI',
  metadata: 'The description and links',
  context: 'The launch context',
};

const NOTHING = 'Nothing was sent';
const eth = (wei: unknown) => `${Number(wei) / 1e18} ETH`;
/** A setting only the launcher's owner can send: a creator's launch never reaches it. */
const ownerOnly = (code: string, what: string): CoinLaunchProblem => ({ code, message: `${what} This is a setting of the launcher’s owner, not of a launch. ${NOTHING}.`, reread: false });

type Ctx = { pair?: string | null };

/** One sentence per error name. Kept as a table so a test can hold it against the ABI: no error of the launcher is left to the fallback. */
const PROBLEMS: Record<string, (a: readonly unknown[], ctx: Ctx) => CoinLaunchProblem> = {
  // --- the pins: what the creator was shown has moved
  StaleConfig: (a) => ({ code: 'StaleConfig', message: `The launch settings changed after this launch was prepared (version ${String(a[0])} is now ${String(a[1])}). ${NOTHING}: the new numbers are read again, check them and press Launch again.`, reread: true }),
  LockedSharesChanged: (a) => ({ code: 'LockedSharesChanged', message: `The platform’s share changed to ${Number(a[1]) / 100}% after this launch was prepared. ${NOTHING}: check the new split and press Launch again.`, reread: true }),
  LaunchFeeAboveMax: (a) => ({ code: 'LaunchFeeAboveMax', message: `The launch fee is now ${eth(a[0])}, above the ${eth(a[1])} you were shown. ${NOTHING}: check the new total and press Launch again.`, reread: true }),
  InsufficientValue: () => ({ code: 'InsufficientValue', message: `The ETH sent does not cover the dev buy and the launch fees. ${NOTHING}: press Launch again.`, reread: true }),
  MinDevBuyOutRequired: () => ({ code: 'MinDevBuyOutRequired', message: `A dev buy needs a minimum number of coins. ${NOTHING}: press Launch again to quote the dev buy.`, reread: true }),
  // --- the pair
  QuoteBlocked: (_a, ctx) => ({ code: 'QuoteBlocked', message: `${ctx.pair ?? 'This pair'} is closed for new coins right now. ${NOTHING}: pick another pair.`, reread: true }),
  QuoteNotRegistered: (_a, ctx) => ({ code: 'QuoteNotRegistered', message: `${ctx.pair ?? 'This pair'} is no longer offered. ${NOTHING}: pick another pair.`, reread: true }),
  // --- the settings' own rules (the form checks them first; these are the launcher saying the same)
  TaxOutOfBounds: () => ({ code: 'TaxOutOfBounds', message: `The buy or sell tax is outside what the launcher takes right now. ${NOTHING}: the range is read again, set the tax inside it.`, reread: true }),
  SharesExceedPool: () => ({ code: 'SharesExceedPool', message: `The burn and holder dividends take more than the platform’s share leaves. ${NOTHING}: lower one of them.`, reread: true }),
  DividendHoldingMismatch: () => ({ code: 'DividendHoldingMismatch', message: `Holder dividends need a minimum holding, and a minimum holding needs holder dividends. ${NOTHING}: set both or neither.`, reread: false }),
  InvalidRewardCount: () => ({ code: 'InvalidRewardCount', message: `The number of creator-funds recipients is not allowed. ${NOTHING}: the limit is read again, check the rows.`, reread: true }),
  InvalidRewardBps: () => ({ code: 'InvalidRewardBps', message: `The creator-funds rows must each be above 0% and add up to exactly 100%. ${NOTHING}.`, reread: false }),
  InvalidRewardRecipient: () => ({ code: 'InvalidRewardRecipient', message: `A creator-funds recipient is not a valid wallet address. ${NOTHING}: check the rows.`, reread: false }),
  InvalidRewardAdmin: () => ({ code: 'InvalidRewardAdmin', message: `A creator-funds admin is not a valid wallet address. ${NOTHING}: check the rows.`, reread: false }),
  ZeroSlotWeight: () => ({ code: 'ZeroSlotWeight', message: `One creator-funds row is too small to receive anything. ${NOTHING}: give it a larger percentage or remove it.`, reread: false }),
  // --- the texts
  EmptyNameOrSymbol: () => ({ code: 'EmptyNameOrSymbol', message: `The coin needs a name and a ticker. ${NOTHING}.`, reread: false }),
  StringTooLong: (a) => {
    const field = String(a[0]);
    return { code: 'StringTooLong', field, message: `${STRING_WORDS[field] ?? field} is ${String(a[1])} bytes; the launcher takes at most ${String(a[2])}. Shorten it and try again.`, reread: false };
  },
  // --- the dev buy
  InvalidDevBuy: () => ({ code: 'InvalidDevBuy', message: `A dev buy is paid either in ETH or in the paired token, not both, and an ETH pair takes ETH only. ${NOTHING}.`, reread: false }),
  DevBuyRouteMissing: (_a, ctx) => ({ code: 'DevBuyRouteMissing', message: `A dev buy paid in ETH is not available for ${ctx.pair ?? 'this pair'}. ${NOTHING}: pay the dev buy in ${ctx.pair ?? 'the paired token'}, or launch without one.`, reread: true }),
  DevBuyFundingMismatch: (a, ctx) => ({ code: 'DevBuyFundingMismatch', message: `${ctx.pair ?? 'The paired token'} did not arrive whole from your wallet (${String(a[1])} of ${String(a[0])} units), so it cannot fund a dev buy. ${NOTHING}: launch without a dev buy and buy from the coin’s page.`, reread: false }),
  SafeERC20FailedOperation: (_a, ctx) => ({ code: 'SafeERC20FailedOperation', message: `Your ${ctx.pair ?? 'paired token'} could not be moved for the dev buy: approve the launcher for the amount and hold at least that much. ${NOTHING}.`, reread: true }),
  LaunchBuyAdapterNotConfigured: () => ({ code: 'LaunchBuyAdapterNotConfigured', message: `Dev buys are off right now. ${NOTHING}: launch without one and buy from the coin’s page.`, reread: false }),
  InvalidLaunchBuyParams: () => ({ code: 'InvalidLaunchBuyParams', message: `The dev buy was refused by the launch factory. ${NOTHING}: launch without one and buy from the coin’s page.`, reread: false }),
  // --- privacy
  PrivacyUnavailable: () => ({ code: 'PrivacyUnavailable', message: `Privacy is switched off for new coins right now. ${NOTHING}: launch without it; you can switch it on later from the coin’s page.`, reread: true }),
  PrivacyAlreadyEnabled: () => ({ code: 'PrivacyAlreadyEnabled', message: 'This coin already has privacy switched on.', reread: true }),
  InvalidWrapper: () => ({ code: 'InvalidWrapper', message: `The private version of this coin could not be set up. ${NOTHING}: try again later, or launch without privacy.`, reread: false }),
  // --- the creator's edits
  NotCoinCreator: () => ({ code: 'NotCoinCreator', message: 'Only the wallet that launched this coin can do this.', reread: false }),
  MetadataNotEditable: () => ({ code: 'MetadataNotEditable', message: 'This coin’s image and metadata are locked for good.', reread: false }),
  // --- the launcher and the factory as a whole
  EnforcedPause: () => ({ code: 'EnforcedPause', message: `Launches are paused by the platform. ${NOTHING}.`, reread: false }),
  LaunchCreationDisabled: () => ({ code: 'LaunchCreationDisabled', message: `The launch factory is not taking launches right now. ${NOTHING}: try again later.`, reread: false }),
  LaunchExpired: () => ({ code: 'LaunchExpired', message: `The launch was not included in time. ${NOTHING}: press Launch again.`, reread: true }),
  InvalidTokenAddressSuffix: () => ({ code: 'InvalidTokenAddressSuffix', message: `The coin’s address is no longer valid for this launch. ${NOTHING}: press Launch again to find a new one.`, reread: true }),
  LaunchSaltUsed: () => ({ code: 'LaunchSaltUsed', message: `The coin’s address is already taken. ${NOTHING}: press Launch again to find a new one.`, reread: true }),
  InvalidTaxConfiguration: () => ({ code: 'InvalidTaxConfiguration', message: `The launch factory refuses this tax and split. ${NOTHING}: the range is read again, check the token settings.`, reread: true }),
  InvalidMinimumDividendHoldingRequirement: () => ({ code: 'InvalidMinimumDividendHoldingRequirement', message: `The minimum holding for dividends is under what the launch factory takes. ${NOTHING}: the minimum is read again, raise it.`, reread: true }),
  AntiSnipeUnavailable: () => ({ code: 'AntiSnipeUnavailable', message: `The sniper tax is not available right now. ${NOTHING}: switch it off and launch again.`, reread: false }),
  UnknownLaunchToken: () => ({ code: 'UnknownLaunchToken', message: 'This is not a coin of Bootr’s launch factory.', reread: false }),
  NotCurrentCreator: () => ({ code: 'NotCurrentCreator', message: 'The launcher no longer holds this coin’s creator rights, so it cannot change it.', reread: false }),
  FailedCall: () => ({ code: 'FailedCall', message: `A payment inside the launch (the launch fee, or the ETH sent back to you) could not be made. ${NOTHING}. If your wallet is a contract, it must be able to receive ETH.`, reread: false }),
  InsufficientBalance: () => ({ code: 'InsufficientBalance', message: `The launcher could not pay out the ETH it owed inside the launch. ${NOTHING}: press Launch again.`, reread: true }),
  ReentrancyGuardReentrantCall: () => ({ code: 'ReentrancyGuardReentrantCall', message: `The launcher refuses a call made from inside another call to it. ${NOTHING}.`, reread: false }),
  // --- owner-only settings: a launch never reverts with these
  ZeroAddress: () => ownerOnly('ZeroAddress', 'An address the launcher needs is empty.'),
  InvalidPlatformShare: () => ownerOnly('InvalidPlatformShare', 'The platform’s share is outside its limits.'),
  InvalidMinPlatformBps: () => ownerOnly('InvalidMinPlatformBps', 'The floor under the platform’s share is outside its limits.'),
  InvalidTaxBounds: () => ownerOnly('InvalidTaxBounds', 'The tax range is not valid.'),
  InvalidRewardRowLimit: () => ownerOnly('InvalidRewardRowLimit', 'The limit on creator-funds recipients is not valid.'),
  LaunchFeeTooHigh: () => ownerOnly('LaunchFeeTooHigh', 'The launch fee is above the launcher’s ceiling.'),
  DevBuyRouteFeeOutOfBounds: () => ownerOnly('DevBuyRouteFeeOutOfBounds', 'The fee tier of a dev-buy route is not allowed.'),
  DevBuyRouteNotFactoryPool: () => ownerOnly('DevBuyRouteNotFactoryPool', 'The pool of a dev-buy route is not the Uniswap pool for that pair.'),
  WrapperFactoryNotContract: () => ownerOnly('WrapperFactoryNotContract', 'The address set for private versions is not a contract.'),
  RenounceDisabled: () => ownerOnly('RenounceDisabled', 'The launcher always keeps an owner.'),
  ExpectedPause: () => ownerOnly('ExpectedPause', 'The launcher is not paused.'),
  OwnableInvalidOwner: () => ownerOnly('OwnableInvalidOwner', 'That address cannot own the launcher.'),
  OwnableUnauthorizedAccount: () => ownerOnly('OwnableUnauthorizedAccount', 'Only the launcher’s owner can send this.'),
};

/** The error names this file has words for (a test holds them against both ABIs). */
export const COIN_LAUNCH_ERROR_NAMES: readonly string[] = Object.keys(PROBLEMS);

/**
 * A launch's (or an edit's) revert in plain words. Null for an error that is not a revert (a rejected wallet prompt, a
 * network error): the caller shows its own words. `devBuy` turns a revert without a known reason into "the dev buy may
 * now deliver less than your minimum", which is what the factory's swap adapter reverts with.
 */
export function coinLaunchProblem(err: unknown, opts: { devBuy?: boolean; pair?: string | null } = {}): CoinLaunchProblem | null {
  const r = coinRevertOf(err);
  if (!r) {
    if (err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError) && opts.devBuy) {
      return { code: 'reverted', message: `The launch would revert. If the price moved, the dev buy may now deliver fewer coins than your minimum: press Launch again for a fresh quote, or raise the slippage. ${NOTHING}.`, reread: true };
    }
    return null;
  }
  if (r.errorName === 'Error') {
    // A require string. The swap adapter's, under the creator's minimum: "ERR_EXCEEDED_SLIPPAGE:minReturn not reached".
    const reason = String(r.args[0] ?? '');
    if (/SLIPPAGE|minReturn/i.test(reason)) {
      return { code: 'DevBuyBelowMinimum', message: `The dev buy would now deliver fewer coins than your minimum (the price moved since the quote). ${NOTHING}: press Launch again for a fresh quote, or raise the slippage.`, reread: true };
    }
    return { code: 'reverted', message: `The launch reverts: ${reason || 'no reason given'}. ${NOTHING}.`, reread: false };
  }
  const known = PROBLEMS[r.errorName];
  return known ? known(r.args, { pair: opts.pair ?? null }) : { code: r.errorName, message: `The launcher refuses this (${r.errorName}). ${NOTHING}.`, reread: false };
}

/** A simulated launch that reverted, with the launcher's or the factory's reason in plain words. */
export class CoinLaunchRefused extends Error {
  constructor(readonly problem: CoinLaunchProblem) {
    super(problem.message);
    this.name = 'CoinLaunchRefused';
  }
}
