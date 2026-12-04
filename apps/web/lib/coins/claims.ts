/**
 * A recipient's withdrawal of a coin's tax share (coins without an agent). Every fee slot of a coin is credited in the
 * fee escrow of Bootr's launch factory on each trade, in the pool's paired asset; the escrow keeps one balance per
 * recipient and asset across every coin of the factory (`owed(recipient, currency)`, the zero address being ETH), and
 * `claimFor(recipient, currency)` pays all of it to the recipient, whoever sends it. The burn share is credited in the
 * coin itself, to the dead address, never to a slot recipient; the coin is read too, and offered only while the escrow
 * holds some of it for this wallet. No React, no env.
 */
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { launchFeeEscrowAbi } from '../abi/launchAdmin';
import type { Coin, CoinFeeSlot } from './types';

/** One currency a recipient may hold in the escrow: the coin's paired asset, or the coin itself. */
export type ClaimAsset = { currency: Address; symbol: string; decimals: number; side: 'paired' | 'coin' };

/** What a recipient of this coin can hold in the escrow because of it: the paired asset first, then the coin. */
export function claimAssetsOf(coin: Pick<Coin, 'id' | 'symbol' | 'pairedToken' | 'pairedSymbol' | 'pairedDecimals'>): ClaimAsset[] {
  return [
    { currency: BigInt(coin.pairedToken) === 0n ? zeroAddress : coin.pairedToken, symbol: coin.pairedSymbol, decimals: coin.pairedDecimals, side: 'paired' },
    { currency: coin.id, symbol: coin.symbol, decimals: 18, side: 'coin' },
  ];
}

/**
 * The coin's slots this wallet receives: the creator's row and the extra recipient rows whose recipient is `wallet`.
 * The platform's locked row is withdrawn from the admin console, never here. Empty without a wallet.
 */
export function sharesOf(wallet: string | null | undefined, slots: readonly CoinFeeSlot[]): CoinFeeSlot[] {
  if (!wallet) return [];
  const me = wallet.toLowerCase();
  return slots.filter((s) => (s.kind === 'creator' || s.kind === 'recipient') && s.recipient.toLowerCase() === me);
}

export type Withdrawable = ClaimAsset & {
  /** The escrow's own balance for this wallet (raw units); null while it is read or when the read failed. */
  amount: bigint | null;
};

/**
 * The rows the panel shows, in the order of `assets`: the paired asset always (with its balance, zero included, or
 * null while unknown), the coin only when the escrow holds some of it for this wallet.
 */
export function withdrawableOf(assets: readonly ClaimAsset[], amounts: readonly (bigint | null | undefined)[]): Withdrawable[] {
  return assets.flatMap((a, i) => {
    const amount = amounts[i] ?? null;
    if (a.side === 'coin' && !(amount != null && amount > 0n)) return [];
    return [{ ...a, amount }];
  });
}

/** The revert's name and arguments against `abi`, from a viem error (any depth) or raw revert data. */
export function revertOf(err: unknown, abi: Abi): { errorName: string; args: readonly unknown[] } | null {
  let raw: Hex | undefined;
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (reverted?.data?.errorName) return { errorName: reverted.data.errorName, args: reverted.data.args ?? [] };
    raw = reverted?.raw ?? ((err.walk((e) => typeof (e as { data?: unknown }).data === 'string') as { data?: Hex } | null)?.data as Hex | undefined);
  } else if (typeof err === 'string' && err.startsWith('0x')) {
    raw = err as Hex;
  }
  if (!raw || raw.length < 10) return null;
  try {
    const d = decodeErrorResult({ abi, data: raw });
    return { errorName: d.errorName, args: (d.args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

const NOTHING = 'Nothing was sent.';

/**
 * A withdrawal's revert in plain words, for the coin page and the console. Null for anything that is not a revert (a
 * rejected prompt, a network error): the caller shows its own words. `symbol` names the asset.
 */
export function withdrawProblem(err: unknown, symbol: string): string | null {
  let r = revertOf(err, launchFeeEscrowAbi);
  // The PoolManager wraps a failed payout: read the reason inside it.
  if (r?.errorName === 'WrappedError') r = revertOf(r.args[2] as Hex, launchFeeEscrowAbi) ?? r;
  if (!r) {
    if (err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError)) return `The withdrawal would fail. ${NOTHING}`;
    return null;
  }
  switch (r.errorName) {
    case 'NothingToClaim':
      return `There is no ${symbol} to withdraw right now. ${NOTHING}`;
    case 'NativeTransferFailed':
    case 'ERC20TransferFailed':
    case 'WrappedError':
      return `The ${symbol} could not be paid to the receiving wallet. If it is a contract, it must be able to receive ${symbol}. ${NOTHING}`;
    case 'ReentrancyGuardReentrantCall':
      return `The withdrawal was refused because it ran inside another withdrawal. ${NOTHING}`;
    default:
      return `The withdrawal would fail (${r.errorName}). ${NOTHING}`;
  }
}
