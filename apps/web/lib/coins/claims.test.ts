import { describe, expect, it } from 'vitest';
import { BaseError, ContractFunctionRevertedError, encodeErrorResult, zeroAddress, type Address } from 'viem';
import { launchFeeEscrowAbi } from '../abi/launchAdmin';
import { claimAssetsOf, sharesOf, withdrawableOf, withdrawProblem } from './claims';
import { mockCoins } from './mock';
import type { CoinFeeSlot } from './types';

/**
 * A recipient's withdrawal on the coin page: which wallet sees a share, which assets it can withdraw (the escrow's own
 * balance per asset), and the escrow's reverts in words.
 */
const CREATOR = '0x1111111111111111111111111111111111111111' as Address;
const FRIEND = '0x2222222222222222222222222222222222222222' as Address;
const PLATFORM = '0x000000000000000000000000000000000000b007' as Address;
const LAUNCHER = '0x00000000000000000000000000000000c01a0000' as Address;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Address;
const COIN = '0x3660612c2783162b4dc15e9dbaa460e79fcbbbbb' as Address;

const slots: CoinFeeSlot[] = [
  { slot: 0, recipient: PLATFORM, admin: LAUNCHER, weightBps: 3000, bps: 2700, kind: 'platform' },
  { slot: 1, recipient: CREATOR, admin: CREATOR, weightBps: 5000, bps: 4500, kind: 'creator' },
  { slot: 2, recipient: FRIEND, admin: CREATOR, weightBps: 2000, bps: 1800, kind: 'recipient' },
];

const reverted = (data: `0x${string}`) =>
  new BaseError('reverted', { cause: new ContractFunctionRevertedError({ abi: [], functionName: 'claimFor', data }) });

describe('which wallet sees a share', () => {
  it('the creator sees its own row, an extra recipient its own, nobody else anything', () => {
    expect(sharesOf(CREATOR, slots).map((s) => s.slot)).toEqual([1]);
    expect(sharesOf(FRIEND.toUpperCase().replace('0X', '0x'), slots).map((s) => s.slot)).toEqual([2]);
    expect(sharesOf('0x3333333333333333333333333333333333333333', slots)).toEqual([]);
    expect(sharesOf(undefined, slots)).toEqual([]);
  });

  it('the platform’s locked row is never offered on the coin page, even to the platform’s wallet', () => {
    expect(sharesOf(PLATFORM, slots)).toEqual([]);
  });

  it('a wallet holding two rows of one coin gets both', () => {
    const two = [...slots, { slot: 3, recipient: CREATOR, admin: CREATOR, weightBps: 0, bps: 100, kind: 'recipient' as const }];
    expect(sharesOf(CREATOR, two).map((s) => s.slot)).toEqual([1, 3]);
  });
});

describe('what can be withdrawn, per asset', () => {
  const ethCoin = { id: COIN, symbol: 'QLED', pairedToken: zeroAddress, pairedSymbol: 'ETH', pairedDecimals: 18 };
  const usdcCoin = { ...ethCoin, pairedToken: USDC, pairedSymbol: 'USDC', pairedDecimals: 6 };

  it('the paired asset first (the zero address for ETH, as the escrow keys it), then the coin', () => {
    expect(claimAssetsOf(ethCoin)).toEqual([
      { currency: zeroAddress, symbol: 'ETH', decimals: 18, side: 'paired' },
      { currency: COIN, symbol: 'QLED', decimals: 18, side: 'coin' },
    ]);
    expect(claimAssetsOf(usdcCoin)[0]).toEqual({ currency: USDC, symbol: 'USDC', decimals: 6, side: 'paired' });
  });

  it('the paired asset shows at zero and while unknown; the coin only while the escrow holds some for the wallet', () => {
    const assets = claimAssetsOf(usdcCoin);
    expect(withdrawableOf(assets, [18_500_000n, 0n]).map((r) => [r.symbol, r.amount])).toEqual([['USDC', 18_500_000n]]);
    expect(withdrawableOf(assets, [0n, 5n * 10n ** 18n]).map((r) => [r.symbol, r.amount])).toEqual([
      ['USDC', 0n],
      ['QLED', 5n * 10n ** 18n],
    ]);
    expect(withdrawableOf(assets, [null, null]).map((r) => [r.symbol, r.amount])).toEqual([['USDC', null]]);
    expect(withdrawableOf(assets, []).map((r) => r.amount)).toEqual([null]);
  });

  it('mock mode: the seeded creator has its paired asset waiting, a withdrawal empties it, other balances stay', () => {
    const d = mockCoins.detail(mockCoins.list({}, null, 50).items.find((c) => c.pairedSymbol === 'USDC')!.id)!;
    const creator = d.coin.creator;
    const before = mockCoins.owed(creator, d.coin.pairedToken);
    expect(before).toBeGreaterThan(0n);
    expect(mockCoins.owed(creator, d.coin.id)).toBe(0n);
    const platformEth = mockCoins.owed(PLATFORM, zeroAddress);
    expect(mockCoins.claim(creator, d.coin.pairedToken)).toBe(before);
    expect(mockCoins.owed(creator, d.coin.pairedToken)).toBe(0n);
    expect(mockCoins.owed(PLATFORM, zeroAddress)).toBe(platformEth);
  });
});

describe('the escrow’s reverts in words', () => {
  it('an empty balance, a recipient that cannot receive, and one the page does not know', () => {
    const nothing = encodeErrorResult({ abi: launchFeeEscrowAbi, errorName: 'NothingToClaim' });
    expect(withdrawProblem(reverted(nothing), 'ETH')).toBe('There is no ETH to withdraw right now. Nothing was sent.');
    expect(withdrawProblem(nothing, 'USDC')).toBe('There is no USDC to withdraw right now. Nothing was sent.');

    const native = encodeErrorResult({ abi: launchFeeEscrowAbi, errorName: 'NativeTransferFailed' });
    const wrapped = encodeErrorResult({ abi: launchFeeEscrowAbi, errorName: 'WrappedError', args: [CREATOR, '0x00000000', native, '0x'] });
    expect(withdrawProblem(reverted(wrapped), 'ETH')).toBe('The ETH could not be paid to the receiving wallet. If it is a contract, it must be able to receive ETH. Nothing was sent.');

    const notHook = encodeErrorResult({ abi: launchFeeEscrowAbi, errorName: 'NotHook' });
    expect(withdrawProblem(notHook, 'ETH')).toBe('The withdrawal would fail (NotHook). Nothing was sent.');
  });

  it('a revert without known data still says nothing was sent; anything that is not a revert is left to the caller', () => {
    expect(withdrawProblem(reverted('0xdeadbeef'), 'ETH')).toBe('The withdrawal would fail. Nothing was sent.');
    expect(withdrawProblem(new Error('User rejected the request.'), 'ETH')).toBeNull();
    expect(withdrawProblem(new BaseError('network down'), 'ETH')).toBeNull();
  });
});
