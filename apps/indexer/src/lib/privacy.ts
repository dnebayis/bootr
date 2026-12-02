/**
 * What a privacy wrapper's logs make public (docs/design/private-launches.md sections 3 and 4). A coin with privacy
 * has one wrapper contract, Inco's; holders wrap the coin into a private balance, send it privately and unwrap it. No
 * Ponder imports here: the handlers in src/privacy.ts are thin wrappers around these.
 *
 * Checked against real logs of a live wrapper (privacy.test.ts):
 * - a wrap is `ConfidentialTransfer(from = 0x0, to, handle)`. The wrapper has no event with the amount: the amount is
 *   the coin's own `Transfer` into the vault that the same call made just before the mint, in the clear;
 * - an unwrap is `ConfidentialTransfer(from, to = 0x0, handle)`, `Burn(from, value, success)`, the vault's payout and
 *   then `Unwrapped(from, to, amount)`, amount in the clear;
 * - a private send is `ConfidentialTransfer(from, to, handle)` alone: who sent to whom is public, how much is not.
 * A `handle` is a reference to an encrypted amount. It says nothing by itself, and nothing here treats it as an amount.
 */
import { toEventSelector, type Address, type Hex } from 'viem';

import { Erc20Abi } from '../../abis/Erc20';
import { PrivacyWrapperAbi } from '../../abis/PrivacyWrapper';
import { decodeLog, type AnyLog } from './coin-launch';

const lc = <T extends string>(a: T) => a.toLowerCase() as T;
const ZERO = '0x0000000000000000000000000000000000000000';

/** What one `ConfidentialTransfer` is: a mint (`wrap`), a burn (an unwrap's, or a bare `burn`) or a private send. */
export type ConfidentialMove = 'wrap' | 'burn' | 'transfer';

export function confidentialMove(from: string, to: string): ConfidentialMove {
  if (lc(from) === ZERO) return 'wrap';
  if (lc(to) === ZERO) return 'burn';
  return 'transfer';
}

/** One event of a wrapper, decoded. `handle` is the encrypted-amount reference; `amount` only where the log has one in the clear. */
export type WrapperEvent =
  | { eventName: 'ConfidentialTransfer'; move: ConfidentialMove; from: Address; to: Address; handle: Hex }
  | { eventName: 'Unwrapped'; from: Address; to: Address; amount: bigint }
  | { eventName: 'Burn'; from: Address; amount: bigint; success: Hex }
  | { eventName: 'AmountDisclosed'; handle: Hex; amount: bigint };

export function decodeWrapperEvent(eventName: string, args: Record<string, unknown>): WrapperEvent | null {
  if (eventName === 'ConfidentialTransfer') {
    const from = lc(args.from as Address);
    const to = lc(args.to as Address);
    return { eventName, move: confidentialMove(from, to), from, to, handle: lc(args.amount as Hex) };
  }
  if (eventName === 'Unwrapped') return { eventName, from: lc(args.from as Address), to: lc(args.to as Address), amount: args.amount as bigint };
  if (eventName === 'Burn') return { eventName, from: lc(args.from as Address), amount: args.value as bigint, success: lc(args.success as Hex) };
  if (eventName === 'AmountDisclosed') return { eventName, handle: lc(args.encryptedAmount as Hex), amount: args.amount as bigint };
  return null;
}

/** One log of a wrapper, decoded; null for a log of anything else. */
export function decodeWrapperLog(l: AnyLog): WrapperEvent | null {
  const ev = decodeLog(PrivacyWrapperAbi, l);
  return ev ? decodeWrapperEvent(ev.eventName, ev.args) : null;
}

/**
 * The deposit behind a wrap: the coin's `Transfer` into the vault that precedes the wrapper's mint at `mintLogIndex`,
 * the nearest one. `wrap` moves the coins and mints in one call, so that transfer is the wrap's own; a coin sent to
 * the vault with no mint after it is not a wrap and is never taken for one, because every mint takes the transfer
 * right before it. With the vault unknown the nearest transfer of the coin before the mint is taken. Null when the
 * receipt has none: the wrap is then recorded without an amount rather than with a guessed one.
 */
export function wrapDeposit(
  logs: readonly (AnyLog & { logIndex: number })[],
  a: { coin: string; vault: string | null; mintLogIndex: number },
): { payer: Address; amount: bigint; logIndex: number } | null {
  const coin = lc(a.coin);
  const vault = a.vault ? lc(a.vault) : null;
  let found: { payer: Address; amount: bigint; logIndex: number } | null = null;
  for (const l of logs) {
    if (lc(l.address) !== coin || l.logIndex >= a.mintLogIndex) continue;
    const ev = decodeLog(Erc20Abi, l);
    if (ev?.eventName !== 'Transfer') continue;
    if (vault && lc(ev.args.to as string) !== vault) continue;
    if (!found || l.logIndex > found.logIndex) found = { payer: lc(ev.args.from as Address), amount: ev.args.value as bigint, logIndex: l.logIndex };
  }
  return found;
}

const topic = (name: string) => toEventSelector((PrivacyWrapperAbi as readonly { type: string; name?: string }[]).find((i) => i.type === 'event' && i.name === name)! as never);

/** topic0 of the wrapper's events (pinned by privacy.test.ts against the live wrapper's logs). */
export const PRIVACY_TOPICS = {
  ConfidentialTransfer: topic('ConfidentialTransfer'),
  Unwrapped: topic('Unwrapped'),
  Burn: topic('Burn'),
  AmountDisclosed: topic('AmountDisclosed'),
  OperatorSet: topic('OperatorSet'),
} as const;
