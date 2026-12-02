/**
 * Inco's fee per encrypted input (the executor's `getFee()`, 1e12 wei on Base on 2026-12-03), shown where a holder pays
 * it: Send privately carries one encrypted amount. Keep private and Take out carry none, so they pay no Inco fee, only
 * the network's. No React, no env.
 */
import { formatEther } from 'viem';
import { HOLDER_COPY } from '../privacy-copy';
import type { PrivateAction } from './problems';

/** Encrypted inputs per action: only a private send hides an amount it brings in. */
export const ENCRYPTED_INPUTS: Record<PrivateAction, number> = { wrap: 0, unwrap: 0, send: 1 };

/** "0.000001" for 1e12 wei: the full figure, never rounded to zero. */
export function feeEth(wei: bigint): string {
  return formatEther(wei);
}

/** The fee line of an action, or null where it pays none. Unread (null) says it is read before sending. */
export function feeLine(action: PrivateAction, wei: bigint | null | undefined): string | null {
  const n = ENCRYPTED_INPUTS[action];
  if (n === 0) return null;
  if (wei === null || wei === undefined) return HOLDER_COPY.feeUnread;
  return HOLDER_COPY.fee(feeEth(wei * BigInt(n)));
}
