/**
 * The steps of Keep private, Take out and Send privately as one state machine, so the page shows where a holder is and
 * never shows "done" before the chain has confirmed.
 *
 * - Keep private (`wrap`): checking → [approve in the wallet → approval confirming] → wallet → confirming → done.
 * - Take out (`unwrap`): checking → [session signature] → waiting for Inco's signers (slow after a while) → wallet →
 *   confirming → done. Inco's signers attest "private balance ≥ amount" before the transaction exists; while their
 *   service is paused or down this is where it stops, with nothing taken from the private balance.
 * - Send privately (`send`): checking → hiding the amount (the encrypted input) → wallet → confirming → done.
 *
 * `done` is reachable only from `confirming`, which only a sent transaction reaches: the runner sends `confirmed`
 * after the receipt (and Inco's SDK after its confirmations). An event a step does not expect is ignored, so a late or
 * stray event can never move the page backwards or skip the chain. No React, no env.
 */
import type { Hex } from 'viem';
import { HOLDER_COPY } from '../privacy-copy';
import type { PrivacyProblem, PrivateAction } from './problems';

export type { PrivateAction };

export type FlowState =
  | { stage: 'idle' }
  | { stage: 'checking' }
  | { stage: 'approve'; confirming: boolean }
  | { stage: 'session' }
  | { stage: 'inco'; slow: boolean }
  | { stage: 'encrypting' }
  | { stage: 'wallet'; approved: boolean }
  | { stage: 'confirming'; hash: Hex | null; approved: boolean }
  | { stage: 'done'; hash: Hex | null; amount: bigint }
  | { stage: 'failed'; problem: PrivacyProblem };

export type FlowEvent =
  | { type: 'start' }
  | { type: 'approve-prompt' }
  | { type: 'approve-sent' }
  | { type: 'session-prompt' }
  | { type: 'signed' }
  | { type: 'inco-wait' }
  | { type: 'inco-slow' }
  | { type: 'encrypting' }
  | { type: 'wallet-prompt' }
  | { type: 'sent'; hash: Hex | null }
  | { type: 'confirmed'; hash: Hex | null; amount: bigint }
  | { type: 'failed'; problem: PrivacyProblem }
  | { type: 'reset' };

export const IDLE: FlowState = { stage: 'idle' };

/** How long Inco's signers may take before the page says they are slow. */
export const INCO_SLOW_MS = 20_000;

/** The stages each action passes through (besides idle, checking, done and failed). */
const STAGES: Record<PrivateAction, ReadonlySet<FlowState['stage']>> = {
  wrap: new Set(['approve', 'wallet', 'confirming']),
  unwrap: new Set(['session', 'inco', 'wallet', 'confirming']),
  send: new Set(['encrypting', 'wallet', 'confirming']),
};

export function isBusy(s: FlowState): boolean {
  return s.stage !== 'idle' && s.stage !== 'done' && s.stage !== 'failed';
}

/** The next state, or the same one when the event does not belong here. */
export function flowStep(action: PrivateAction, s: FlowState, e: FlowEvent): FlowState {
  const allowed = STAGES[action];
  const busy = isBusy(s);
  const approved = (s.stage === 'wallet' || s.stage === 'confirming') && s.approved;
  switch (e.type) {
    case 'reset':
      return busy ? s : IDLE;
    case 'start':
      return busy ? s : { stage: 'checking' };
    case 'failed':
      return busy ? { stage: 'failed', problem: e.problem } : s;
    case 'approve-prompt':
      return allowed.has('approve') && s.stage === 'checking' ? { stage: 'approve', confirming: false } : s;
    case 'approve-sent':
      return s.stage === 'approve' && !s.confirming ? { stage: 'approve', confirming: true } : s;
    case 'session-prompt':
      return allowed.has('session') && (s.stage === 'checking' || s.stage === 'inco') ? { stage: 'session' } : s;
    case 'signed':
    case 'inco-wait':
      return allowed.has('inco') && (s.stage === 'checking' || s.stage === 'session') ? { stage: 'inco', slow: false } : s;
    case 'inco-slow':
      return s.stage === 'inco' ? { stage: 'inco', slow: true } : s;
    case 'encrypting':
      return allowed.has('encrypting') && s.stage === 'checking' ? { stage: 'encrypting' } : s;
    case 'wallet-prompt': {
      if (s.stage === 'approve') return s.confirming ? { stage: 'wallet', approved: true } : s;
      const from = s.stage === 'checking' || s.stage === 'inco' || s.stage === 'encrypting' || s.stage === 'session';
      return from ? { stage: 'wallet', approved: false } : s;
    }
    case 'sent':
      return s.stage === 'wallet' ? { stage: 'confirming', hash: e.hash, approved } : s;
    case 'confirmed':
      // Only a transaction the wallet sent and the chain confirmed ends a flow.
      return s.stage === 'confirming' ? { stage: 'done', hash: e.hash ?? s.hash, amount: e.amount } : s;
  }
}

const S = HOLDER_COPY.steps;

/** The line under the button while a step runs; null when nothing runs. */
export function stageLabel(s: FlowState, symbol: string): string | null {
  switch (s.stage) {
    case 'checking':
      return S.checking;
    case 'approve':
      return s.confirming ? S.approveConfirming : S.approve(symbol);
    case 'session':
      return S.session;
    case 'inco':
      return s.slow ? S.incoSlow : S.inco;
    case 'encrypting':
      return S.encrypting;
    case 'wallet':
      return s.approved ? S.walletAfterApprove : S.wallet;
    case 'confirming':
      return S.confirming;
    default:
      return null;
  }
}
