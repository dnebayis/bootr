/**
 * What went wrong with a holder's Keep private, Take out, Send privately or a balance reading, in one plain sentence:
 * every revert the wrapper, the factory behind it, the coin and the executor can give (lib/abi/incoPrivacy.ts), Inco's
 * service failing or pausing, a declined wallet prompt, the wrong network. `sent` says whether a transaction had already
 * left the wallet: before it, "Nothing was sent"; after it, the chain refused it and no balance moved. Inco's SDK errors
 * are recognised by shape (`name` CTokenError, `code`), so this file never loads the SDK. No React, no env.
 */
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, type Hex } from 'viem';
import { incoPrivacyErrorsAbi } from '../../abi/incoPrivacy';
import { HOLDER_COPY } from '../privacy-copy';

const P = HOLDER_COPY.problems;

export type PrivateAction = 'wrap' | 'unwrap' | 'send';

export type PrivacyProblemKind =
  | 'rejected'
  | 'blocked'
  | 'paused'
  | 'inco-down'
  | 'pending'
  | 'balance-low'
  | 'changed'
  | 'no-balance'
  | 'fee'
  | 'gas'
  | 'wallet-low'
  | 'allowance'
  | 'amount'
  | 'recipient'
  | 'wrong-chain'
  | 'network'
  | 'reverted';

export type PrivacyProblem = {
  kind: PrivacyProblemKind;
  /** The sentence with its tail ("Nothing was sent." / "Your balances did not change."). */
  message: string;
  /** Worth pressing the button again as it is (a stale proof, a slow service), as opposed to changing something first. */
  retry: boolean;
  /** The revert's name, when there was one. */
  code?: string;
};

export type ProblemContext = { action: PrivateAction | 'reveal'; symbol: string; chain: string; sent?: boolean; me?: string | null; recipient?: string | null };

/**
 * A revert raised before the wallet (a view check that failed, or mock mode's own refusals), in the shape of a decoded
 * revert so it reads like one.
 */
export class PrivacyRevert extends Error {
  constructor(
    readonly errorName: string,
    readonly args: readonly unknown[] = [],
  ) {
    super(errorName);
    this.name = 'PrivacyRevert';
  }
}

const ERROR_NAMES = new Set<string>(incoPrivacyErrorsAbi.map((e) => e.name));

/** The revert's name and arguments: a PrivacyRevert, a viem error at any depth, or raw revert data. */
export function privacyRevertOf(err: unknown): { errorName: string; args: readonly unknown[] } | null {
  if (err instanceof PrivacyRevert) return { errorName: err.errorName, args: err.args };
  let raw: Hex | undefined;
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (reverted?.data?.errorName && ERROR_NAMES.has(reverted.data.errorName)) return { errorName: reverted.data.errorName, args: reverted.data.args ?? [] };
    raw = reverted?.raw ?? ((err.walk((e) => typeof (e as { data?: unknown }).data === 'string') as { data?: Hex } | null)?.data as Hex | undefined);
  } else if (typeof err === 'string' && err.startsWith('0x')) {
    raw = err as Hex;
  } else {
    // Errors that are not viem's but carry revert data on themselves or a cause (a wallet's own error object).
    raw = findData(err);
  }
  if (!raw || raw.length < 10) return null;
  try {
    const d = decodeErrorResult({ abi: incoPrivacyErrorsAbi, data: raw });
    return { errorName: d.errorName, args: (d.args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

function causes(err: unknown): unknown[] {
  const out: unknown[] = [];
  let cur = err;
  for (let i = 0; cur && i < 10; i++) {
    out.push(cur);
    cur = (cur as { cause?: unknown }).cause;
  }
  return out;
}

function findData(err: unknown): Hex | undefined {
  for (const e of causes(err)) {
    const d = (e as { data?: unknown })?.data;
    if (typeof d === 'string' && /^0x[0-9a-f]{8}/i.test(d)) return d as Hex;
    const nested = (d as { data?: unknown } | undefined)?.data;
    if (typeof nested === 'string' && /^0x[0-9a-f]{8}/i.test(nested)) return nested as Hex;
  }
  return undefined;
}

function text(err: unknown): string {
  return causes(err)
    .flatMap((e) => (typeof e === 'string' ? [e] : [(e as { message?: unknown })?.message, (e as { shortMessage?: unknown })?.shortMessage, (e as { details?: unknown })?.details].filter((v): v is string => typeof v === 'string')))
    .join(' ')
    .toLowerCase();
}

function sdkCode(err: unknown): string | null {
  for (const e of causes(err)) {
    if ((e as { name?: unknown })?.name === 'CTokenError' && typeof (e as { code?: unknown }).code === 'string') return (e as { code: string }).code;
  }
  return null;
}

export function isRejection(err: unknown): boolean {
  const chain = causes(err);
  if (chain.some((e) => (e as { name?: unknown })?.name === 'UserRejectedRequestError')) return true;
  if (chain.some((e) => (e as { code?: unknown })?.code === 4001 || (e as { code?: unknown })?.code === 'ACTION_REJECTED')) return true;
  return /user rejected|user denied|denied transaction|rejected the request/.test(text(err));
}

const lower = (a: unknown) => (typeof a === 'string' ? a.toLowerCase() : '');

function make(kind: PrivacyProblemKind, sentence: string, ctx: ProblemContext, opts: { retry?: boolean; code?: string; tail?: boolean } = {}): PrivacyProblem {
  // Before the wallet sent anything: nothing was sent. After: the chain refused it, so no balance moved.
  const tail = opts.tail === false || ctx.action === 'reveal' ? '' : ` ${ctx.sent ? P.unchanged : P.nothingSent}`;
  return { kind, message: `${sentence}${tail}`, retry: opts.retry ?? false, ...(opts.code ? { code: opts.code } : {}) };
}

function fromRevert(name: string, args: readonly unknown[], ctx: ProblemContext): PrivacyProblem {
  switch (name) {
    case 'AccountBlocklisted': {
      const who = lower(args[0]);
      const sentence = who && who === lower(ctx.me) ? P.blockedSelf : who && who === lower(ctx.recipient) ? P.blockedRecipient : who ? P.blockedOther(String(args[0])) : P.blockedSelf;
      return make('blocked', sentence, ctx, { code: name });
    }
    case 'EnforcedPause':
      return make('paused', P.paused, ctx, { code: name, retry: true });
    case 'UnexpectedDecryptedValue':
      return make('balance-low', P.balanceLow, ctx, { code: name });
    case 'BalanceMayHaveDecreased':
    case 'HandleMismatch':
    case 'InvalidSignature':
    case 'ERC7984InvalidDecryptionAttestation':
      return make('changed', P.changed, ctx, { code: name, retry: true });
    case 'NoCheckpoint':
    case 'ERC7984AccountUninitialized':
      return make('no-balance', P.noBalance, ctx, { code: name });
    case 'ERC7984InsufficientFeePayment':
    case 'FeeNotPaid':
      return make('fee', P.fee, ctx, { code: name, retry: true });
    case 'ERC20InsufficientBalance':
      return make('wallet-low', P.walletLow(ctx.symbol), ctx, { code: name });
    case 'ERC20InsufficientAllowance':
    case 'SafeERC20FailedOperation':
      return make('allowance', P.allowance, ctx, { code: name, retry: true });
    case 'ZeroAmount':
      return make('amount', P.zero, ctx, { code: name });
    case 'ERC7984InvalidReceiver':
      return make('recipient', P.badRecipient, ctx, { code: name });
    default:
      return make('reverted', P.unknownRevert(name), ctx, { code: name });
  }
}

/** The plain sentence for any failure of a holder's action. Never throws. */
export function privacyProblem(err: unknown, ctx: ProblemContext): PrivacyProblem {
  if (isRejection(err)) return make('rejected', P.rejected, { ...ctx, sent: false }, { retry: true });
  const r = privacyRevertOf(err);
  if (r) return fromRevert(r.errorName, r.args, ctx);

  const code = sdkCode(err);
  const t = text(err);
  if (code === 'BALANCE_PENDING' || /not been processed|not.*processed yet/.test(t)) return make('pending', P.pending, ctx, { retry: true });
  if (code === 'WRONG_NETWORK' || code === 'UNSUPPORTED_NETWORK' || /chain ?mismatch|does not match the target chain|wrong network/.test(t)) return make('wrong-chain', P.wrongChain(ctx.chain), { ...ctx, sent: false }, { tail: false });
  if (code === 'INVALID_ADDRESS') return make('recipient', P.badRecipient, ctx);
  if (code === 'INVALID_AMOUNT') return make('amount', P.zero, ctx);
  // Inco's signers did not reach their quorum, refused, or the session could not be made: their service, not the chain.
  if (code === 'DECRYPT_FAILED' || code === 'SESSION_FAILED' || /cannot reach threshold|failed clients exceed limit|kms client \d+|covalidator|quorum/.test(t)) {
    return make('inco-down', P.incoDown, ctx, { retry: true });
  }
  if (/insufficient funds|exceeds the balance of the account/.test(t)) return make('gas', P.gas, ctx);
  if (/transfer amount exceeds balance|erc20insufficientbalance/.test(t)) return make('wallet-low', P.walletLow(ctx.symbol), ctx);
  if (/insufficient allowance|erc20insufficientallowance/.test(t)) return make('allowance', P.allowance, ctx, { retry: true });
  if (code === 'TX_REVERTED' || /transaction reverted|execution reverted/.test(t)) {
    return { kind: 'reverted', message: ctx.sent || code === 'TX_REVERTED' ? `${P.failedOnChain} ${P.unchanged}` : `${P.unknownRevert('no reason given')} ${P.nothingSent}`, retry: false };
  }
  if (code === 'READ_FAILED' || /failed to fetch|network error|timed out|timeout|http request failed|429|too many requests/.test(t)) return make('network', P.network, ctx, { retry: true });
  const first = (causes(err).map((e) => (e as { shortMessage?: unknown })?.shortMessage ?? (e as { message?: unknown })?.message).find((m) => typeof m === 'string') as string | undefined)?.split('\n')[0]?.trim();
  return make('reverted', first && first.length <= 160 ? first : P.network, ctx);
}
