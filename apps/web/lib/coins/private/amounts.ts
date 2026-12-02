/**
 * The amount a holder types to keep private, take out or send privately: read as the coin's raw units (18 decimals for
 * every coin of this path), with one plain sentence when it cannot be used. The ceiling is what the holder is known to
 * have: the wallet's public balance for Keep private, the private balance for Take out and Send privately once the
 * holder has shown it (unknown until then: the chain and Inco's signers have the last word). No React, no env.
 */
import { formatUnits, parseUnits } from 'viem';

export const COIN_UNITS = 18;

export type AmountProblem = 'empty' | 'invalid' | 'too-precise' | 'zero' | 'over';
export type AmountCheck = { ok: true; raw: bigint } | { ok: false; problem: AmountProblem; message: string };

/** Where the ceiling comes from, for its sentence. */
export type AmountCeiling = { raw: bigint; from: 'wallet' | 'private' };

/** A whole-number-friendly reading: 1,000,000, 2.5, 0.000123. */
export function coinAmountLabel(raw: bigint, decimals = COIN_UNITS): string {
  const n = Number(formatUnits(raw, decimals));
  if (n === 0) return '0';
  if (n >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return n.toLocaleString('en-US', { maximumSignificantDigits: 6, maximumFractionDigits: decimals });
}

/** The amount as an input value, in full (the Max button). */
export function amountText(raw: bigint, decimals = COIN_UNITS): string {
  return formatUnits(raw, decimals);
}

export function checkAmount(text: string, opts: { symbol: string; decimals?: number; ceiling?: AmountCeiling | null }): AmountCheck {
  const decimals = opts.decimals ?? COIN_UNITS;
  const s = text.trim().replace(/,/g, '');
  if (s === '') return { ok: false, problem: 'empty', message: '' };
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return { ok: false, problem: 'invalid', message: 'Enter an amount in numbers, like 1000 or 0.5.' };
  const fraction = s.split('.')[1] ?? '';
  if (fraction.length > decimals) return { ok: false, problem: 'too-precise', message: `$${opts.symbol} has at most ${decimals} decimal places.` };
  const raw = parseUnits(s, decimals);
  if (raw === 0n) return { ok: false, problem: 'zero', message: 'Enter an amount above zero.' };
  // The chain counts in uint256, and nothing real comes near 2^128.
  if (raw >= 1n << 128n) return { ok: false, problem: 'invalid', message: 'That amount is too large.' };
  const c = opts.ceiling;
  if (c && raw > c.raw) {
    return {
      ok: false,
      problem: 'over',
      message: c.from === 'wallet' ? `Your wallet holds ${coinAmountLabel(c.raw, decimals)} $${opts.symbol}.` : `Your private balance is ${coinAmountLabel(c.raw, decimals)} $${opts.symbol}.`,
    };
  }
  return { ok: true, raw };
}
