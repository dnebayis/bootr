import { describe, expect, it } from 'vitest';
import { BaseError, ContractFunctionRevertedError, encodeErrorResult, parseEther, zeroAddress, type Address } from 'viem';
import { LAUNCH_PAIRS } from '@bootr/shared/launch-pairs';
import { coinLauncherAbi } from '../abi/coinLauncher.abi';
import { launchFactoryAdminAbi } from '../abi/launchAdmin';
import { blockedFrom, checkCoinDefaults, checkLaunchFee, coinDefaultsDraft, coinDefaultsEqual, INCO_WRAPPER_FACTORY, ownerWriteProblem, privateLaunchesState, readCoinLauncherAdmin, type CoinDefaultsLimits } from './admin';
import { MOCK_COIN_TERMS } from './launch';
import { mockCoinAdmin } from './mock';

/**
 * The admin console's coin launcher panel: the defaults form checked as `setCoinDefaults` checks it, the launch fee
 * under its ceiling, private launches on and off, the blocked pairs, the launcher read in one multicall, and the
 * owner's reverts in words.
 */
const RECIPIENT = '0x000000000000000000000000000000000000b007' as Address;
const LIMITS: CoinDefaultsLimits = { minPlatformBps: 1000, maxLockedShareBps: 5000, maxTaxCeilingBps: 100_000, maxRewardRows: 6 };
const reverted = (data: `0x${string}`) => new BaseError('reverted', { cause: new ContractFunctionRevertedError({ abi: [], functionName: 'x', data }) });

describe('the defaults form', () => {
  const draft = coinDefaultsDraft(MOCK_COIN_TERMS.defaults);

  it('shows the taxes in percent and sends them 1e6-based, unchanged when nothing was edited', () => {
    expect(draft).toEqual({ platformShareBps: '3000', platformRecipient: RECIPIENT, minTaxPct: '1', maxTaxPct: '5', maxRewardRows: '6' });
    const { errors, value } = checkCoinDefaults(draft, LIMITS);
    expect(errors).toEqual([]);
    expect(value).toEqual(MOCK_COIN_TERMS.defaults);
    expect(coinDefaultsEqual(value!, MOCK_COIN_TERMS.defaults)).toBe(true);
    const lower = checkCoinDefaults({ ...draft, minTaxPct: '0.5', maxTaxPct: '2.25' }, LIMITS).value!;
    expect([lower.minTaxBps, lower.maxTaxBps]).toEqual([5_000, 22_500]);
    expect(coinDefaultsEqual(lower, MOCK_COIN_TERMS.defaults)).toBe(false);
  });

  it('refuses what the launcher refuses: the share under the floor or over 5000, a bad tax range, the row limit, the zero recipient', () => {
    const errs = (over: Partial<typeof draft>) => checkCoinDefaults({ ...draft, ...over }, LIMITS).errors;
    expect(errs({ platformShareBps: '999' })).toEqual(['Platform share must be 1000 to 5000 bps.']);
    expect(errs({ platformShareBps: '5001' })).toEqual(['Platform share must be 1000 to 5000 bps.']);
    expect(errs({ platformShareBps: '30.5' })).toEqual(['Platform share must be a whole number of bps.']);
    expect(checkCoinDefaults({ ...draft, platformShareBps: '0' }, { ...LIMITS, minPlatformBps: 0 }).errors).toEqual(['Platform share must be 1 to 5000 bps.']);
    expect(errs({ minTaxPct: '0' })).toEqual(['Min tax must be above 0%.']);
    expect(errs({ minTaxPct: '6' })).toEqual(['Min tax must not be above max tax.']);
    expect(errs({ maxTaxPct: '10.5' })).toEqual(['Max tax must be at most 10%.']);
    expect(errs({ maxTaxPct: '1.23456' })).toEqual(['Taxes must be percentages with at most four decimals.']);
    expect(errs({ maxRewardRows: '0' })).toEqual(['Creator rows must be 1 to 6.']);
    expect(errs({ maxRewardRows: '7' })).toEqual(['Creator rows must be 1 to 6.']);
    expect(errs({ platformRecipient: zeroAddress })).toEqual(['Platform recipient cannot be the zero address.']);
    expect(errs({ platformRecipient: '0x12' })).toEqual(['Platform recipient must be an address.']);
    expect(checkCoinDefaults({ ...draft, maxRewardRows: '9' }, LIMITS).value).toBeNull();
  });
});

describe('the launch fee and private launches', () => {
  it('an ETH amount up to the ceiling', () => {
    const max = parseEther('0.05');
    expect(checkLaunchFee('0.002', max)).toEqual({ wei: parseEther('0.002') });
    expect(checkLaunchFee('0', max)).toEqual({ wei: 0n });
    expect(checkLaunchFee('0.051', max)).toEqual({ error: 'The fee must be at most 0.05 ETH.' });
    expect(checkLaunchFee('abc', max)).toEqual({ error: 'The fee must be an ETH amount.' });
  });

  it('off with no wrapper factory, on through Inco’s, or on through another address', () => {
    expect(privateLaunchesState(null)).toBe('off');
    expect(privateLaunchesState(INCO_WRAPPER_FACTORY.toLowerCase() as Address)).toBe('inco');
    expect(privateLaunchesState('0x1111111111111111111111111111111111111111')).toBe('other');
  });
});

describe('the blocked pairs', () => {
  it('in list order; a failed read blocks nothing and is counted', () => {
    const pairs = LAUNCH_PAIRS.slice(0, 4);
    const r = blockedFrom(pairs, [
      { status: 'success', result: false },
      { status: 'success', result: true },
      { status: 'failure', error: new Error('x') },
      { status: 'success', result: true },
    ]);
    expect(r.blocked.map((p) => p.symbol)).toEqual([pairs[1]!.symbol, pairs[3]!.symbol]);
    expect(r.unread).toBe(1);
  });

  it('mock mode: one pair blocked, block and unblock change it', () => {
    expect(mockCoinAdmin.blocked().map((p) => p.symbol)).toEqual(['cbDOGE']);
    const usdc = LAUNCH_PAIRS[1]!;
    mockCoinAdmin.setBlocked(usdc.address, true);
    expect(mockCoinAdmin.blocked().map((p) => p.symbol)).toEqual(['USDC', 'cbDOGE']);
    mockCoinAdmin.setBlocked(usdc.address, false);
    expect(mockCoinAdmin.blocked().map((p) => p.symbol)).toEqual(['cbDOGE']);
  });
});

describe('reading the launcher', () => {
  it('one multicall of the launcher; a pending owner and a wrapper factory of zero read as none', async () => {
    const calls: string[] = [];
    const answers: Record<string, unknown> = {
      owner: '0x00000000000000000000000000000000000000a1',
      pendingOwner: zeroAddress,
      paused: true,
      coinDefaults: [3000, RECIPIENT, 10_000, 50_000, 6],
      minPlatformBps: 1000,
      launchFeeWei: 0n,
      MAX_LAUNCH_FEE_WEI: parseEther('0.05'),
      wrapperFactory: zeroAddress,
      factory: '0x00000000000000000000000000000000000fac70',
      feeEscrow: '0x000000000000000000000000000000000000e5c0',
      MAX_REWARD_ROWS: 6,
      MAX_LOCKED_SHARE_BPS: 5000,
      MAX_TAX_CEILING_BPS: 100_000,
    };
    const client = {
      multicall: async ({ contracts }: { contracts: { functionName: string }[] }) => {
        calls.push(...contracts.map((c) => c.functionName));
        return contracts.map((c) => answers[c.functionName]);
      },
    } as never;
    const l = await readCoinLauncherAdmin(client, '0x00000000000000000000000000000000c01a0000');
    expect(calls).toEqual(Object.keys(answers));
    expect(l).toMatchObject({ pendingOwner: null, paused: true, wrapperFactory: null, minPlatformBps: 1000, maxRewardRows: 6, defaults: MOCK_COIN_TERMS.defaults });
  });
});

describe('the owner’s reverts in words', () => {
  it('a wallet that is not the owner, the launcher’s own bounds, and an unknown error', () => {
    const notOwner = encodeErrorResult({ abi: coinLauncherAbi, errorName: 'OwnableUnauthorizedAccount', args: [RECIPIENT] });
    expect(ownerWriteProblem(reverted(notOwner))).toBe('The connected wallet may not send this: connect the owner’s wallet (to accept ownership, the pending owner’s). Nothing was sent.');
    expect(ownerWriteProblem(encodeErrorResult({ abi: coinLauncherAbi, errorName: 'InvalidTaxBounds' }))).toBe('The tax range is not valid: the minimum above 0 and at most the maximum, the maximum at most 10%. Nothing was sent.');
    expect(ownerWriteProblem(encodeErrorResult({ abi: coinLauncherAbi, errorName: 'WrapperFactoryNotContract' }))).toBe('That wrapper factory address has no contract on this chain. Nothing was sent.');
    expect(ownerWriteProblem(encodeErrorResult({ abi: coinLauncherAbi, errorName: 'EnforcedPause' }))).toBe('The launcher is already paused. Nothing was sent.');
    expect(ownerWriteProblem(encodeErrorResult({ abi: launchFactoryAdminAbi, errorName: 'ReentrancyGuardReentrantCall' }))).toBe('The contract refuses this (ReentrancyGuardReentrantCall). Nothing was sent.');
    expect(ownerWriteProblem(reverted('0xdeadbeef'))).toBe('The transaction would revert. Nothing was sent.');
    expect(ownerWriteProblem(new Error('User rejected the request.'))).toBeNull();
  });
});
