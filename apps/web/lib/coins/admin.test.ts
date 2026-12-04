import { describe, expect, it } from 'vitest';
import { BaseError, ContractFunctionRevertedError, encodeErrorResult, parseEther, zeroAddress, type Address } from 'viem';
import { LAUNCH_PAIRS, LAUNCH_PAIRS_SOURCE_FACTORY } from '@bootr/shared/launch-pairs';
import { coinLauncherAbi } from '../abi/coinLauncher.abi';
import { launchFactoryAdminAbi } from '../abi/launchAdmin';
import { blockedFrom, checkCoinDefaults, checkLaunchFee, coinDefaultsDraft, coinDefaultsEqual, INCO_WRAPPER_FACTORY, mirrorStatus, ownerWriteProblem, privateLaunchesState, readCoinLauncherAdmin, readStartTickGaps, shareAssets, shareRecipients, shareTotals, startTickGaps, startTickHealthFrom, type CoinDefaultsLimits, type CoinFeeBalanceRow } from './admin';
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

describe('the start-tick mirror', () => {
  const NOW = Date.parse('2026-12-04T12:00:00Z');
  const run = { at: '2026-12-04T11:48:00Z', ran: true, dryRun: false, tracked: 457, equal: 452, planned: 3, updated: 3, capped: 0, misaligned: 0, unlisted: 0, failure: null, sourceQuietDays: 2 };

  it('takes the supervisor’s /health startTicks field by field and refuses anything else', () => {
    expect(startTickHealthFrom({ ok: true, startTicks: run })).toEqual(run);
    expect(startTickHealthFrom({ ok: true, startTicks: null })).toBeNull();
    expect(startTickHealthFrom({ ok: true })).toBeNull();
    expect(startTickHealthFrom(null)).toBeNull();
    expect(startTickHealthFrom({ startTicks: { ...run, tracked: -1 } })).toBeNull();
    expect(startTickHealthFrom({ startTicks: { ...run, at: 'yesterday' } })).toBeNull();
    expect(startTickHealthFrom({ startTicks: { ...run, failure: 'nonsense', sourceQuietDays: 'x' } })).toEqual({ ...run, failure: null, sourceQuietDays: null });
  });

  it('a clean run: compared, sent, skipped, unlisted and the source’s last change', () => {
    const s = mirrorStatus(run, NOW);
    expect(s.tone).toBe('ok');
    expect(s.headline).toBe('Last run 12 min ago.');
    expect(s.facts).toEqual([
      { label: 'Pairs compared', value: '457 (452 already equal)' },
      { label: 'Updates sent', value: '3 of 3' },
      { label: 'Skipped, over the cap', value: '0' },
      { label: 'Skipped, off the tick grid', value: '0' },
      { label: 'Unlisted on the source', value: '0' },
      { label: 'Last change seen on the source', value: '2 days ago' },
    ]);
  });

  it('a pair over the cap, a dry run, a failed batch, a run that could not read, no run, no supervisor', () => {
    expect(mirrorStatus({ ...run, capped: 1 }, NOW).tone).toBe('warn');
    const dry = mirrorStatus({ ...run, dryRun: true, updated: 0, sourceQuietDays: 0 }, NOW);
    expect(dry.headline).toBe('Last run 12 min ago, dry run.');
    expect(dry.facts[1]).toEqual({ label: 'Updates planned (dry run, none sent)', value: '3' });
    expect(dry.facts[5]!.value).toBe('today');
    expect(mirrorStatus({ ...run, updated: 1, failure: 'receipt' }, NOW)).toMatchObject({ tone: 'warn', headline: 'Last run 12 min ago: a batch reverted or was not confirmed.' });
    expect(mirrorStatus({ ...run, ran: false, failure: 'reads', at: '2026-12-04T09:00:00Z' }, NOW)).toEqual({ tone: 'warn', headline: 'Last run 3 h ago did not get to compare: could not read the factories.', facts: [] });
    expect(mirrorStatus(null, NOW)).toEqual({ tone: 'off', headline: 'The start-tick mirror is off or has not run since the supervisor started.', facts: [] });
    expect(mirrorStatus(run, NOW, false).headline).toBe('The supervisor did not answer, so the mirror’s last run is unknown.');
  });

  it('the pairs further apart than the cap, the furthest first; unregistered pairs are not compared, failed reads counted', () => {
    const pairs = LAUNCH_PAIRS.slice(0, 6);
    const cfg = (registered: boolean, tick: number) => ({ status: 'success' as const, result: [registered, 18, tick] });
    const ours = [cfg(true, -1000), cfg(true, -1000), cfg(true, 200), cfg(false, 0), { status: 'failure' as const }, cfg(true, 5000)];
    const source = [cfg(true, -1000), cfg(true, 2200), cfg(true, 2400), cfg(true, 9000), cfg(true, 0), cfg(true, -1000)];
    const r = startTickGaps(pairs, ours, source, 3000);
    expect(r).toMatchObject({ compared: 4, differing: 3, unread: 1 });
    expect(r.gaps.map((g) => [g.pair.symbol, g.ours, g.source, g.move])).toEqual([
      [pairs[5]!.symbol, 5000, -1000, 6000],
      [pairs[1]!.symbol, -1000, 2200, 3200],
    ]);
  });

  it('reads both factories’ quoteConfig of every pair, ours first', async () => {
    const asked: string[] = [];
    const client = {
      multicall: async ({ contracts }: { contracts: { address: string; functionName: string }[] }) => {
        asked.push(`${contracts[0]!.address}:${contracts[0]!.functionName}:${contracts.length}`);
        return contracts.map(() => ({ status: 'success', result: [true, 18, 0] }));
      },
    } as never;
    const r = await readStartTickGaps(client, '0x00000000000000000000000000000000000fac70');
    expect(asked).toEqual([`0x00000000000000000000000000000000000fac70:quoteConfig:${LAUNCH_PAIRS.length}`, `${LAUNCH_PAIRS_SOURCE_FACTORY}:quoteConfig:${LAUNCH_PAIRS.length}`]);
    expect(r).toMatchObject({ compared: LAUNCH_PAIRS.length, differing: 0, gaps: [] });
  });
});

describe('platform fees from coins without an agent', () => {
  const PROTOCOL = '0x000000000000000000000000000000000000c0de' as Address;
  const EARLIER = '0x000000000000000000000000000000000000ea71' as Address;
  const CBBTC = LAUNCH_PAIRS.find((p) => p.symbol === 'cbBTC')!.address;
  const OFF_LIST = '0x9999999999999999999999999999999999999999' as Address;
  const row = (over: Partial<CoinFeeBalanceRow>): CoinFeeBalanceRow => ({
    recipient: RECIPIENT,
    asset: zeroAddress,
    coin: '0x3660612c2783162b4dc15e9dbaa460e79fcbbbbb',
    kind: 'platform',
    credited: '100',
    claimed: '40',
    outstanding: '60',
    creditedUsd: 10,
    claimedUsd: 4,
    ...over,
  });
  const rows = [
    row({}),
    row({ kind: 'protocol', recipient: PROTOCOL, creditedUsd: 5, claimedUsd: 1 }),
    row({ kind: 'antiSnipe', recipient: PROTOCOL, creditedUsd: 2, claimedUsd: 0 }),
    row({ kind: 'dividendRedirected', recipient: PROTOCOL, coin: '0xcc2ea48cdc6e34f4e73094c74b269778841cbbbb', asset: CBBTC, creditedUsd: 0, claimedUsd: 0 }),
    row({ recipient: EARLIER, coin: '0xcc2ea48cdc6e34f4e73094c74b269778841cbbbb', creditedUsd: 3, claimedUsd: 3 }),
    row({ kind: 'creator', recipient: '0x1111111111111111111111111111111111111111', asset: OFF_LIST, creditedUsd: 99, claimedUsd: 99 }),
  ];

  it('dollar totals per share: the protocol’s share counts its anti-snipe and redirected dividends; creator rows count nothing', () => {
    expect(shareTotals(rows)).toEqual({ platformCreditedUsd: 13, platformClaimedUsd: 7, protocolCreditedUsd: 7, protocolClaimedUsd: 1, coins: 2 });
    expect(shareTotals([])).toEqual({ platformCreditedUsd: 0, platformClaimedUsd: 0, protocolCreditedUsd: 0, protocolClaimedUsd: 0, coins: 0 });
  });

  it('the current recipients first, an earlier one the indexer saw after, one entry per address with all its roles', () => {
    expect(shareRecipients(RECIPIENT, PROTOCOL, rows)).toEqual([
      { address: RECIPIENT, roles: ['platform'], current: true },
      { address: PROTOCOL, roles: ['protocol'], current: true },
      { address: EARLIER, roles: ['platform'], current: false },
    ]);
    // On Bootr's factory the protocol's recipient may be the platform's own wallet.
    expect(shareRecipients(RECIPIENT, RECIPIENT.toUpperCase().replace('0X', '0x') as Address, [])).toEqual([{ address: RECIPIENT, roles: ['platform', 'protocol'], current: true }]);
    expect(shareRecipients(null, null, [])).toEqual([]);
  });

  it('the assets to read: ETH and USDC always, then every credited pair in list order, then one off the list by address', () => {
    expect(shareAssets([]).map((a) => a.symbol)).toEqual(['ETH', 'USDC']);
    const assets = shareAssets(rows);
    expect(assets.map((a) => a.symbol)).toEqual(['ETH', 'USDC', 'cbBTC', '0x9999…9999']);
    expect(assets[2]).toEqual({ currency: CBBTC, symbol: 'cbBTC', decimals: 8, side: 'paired' });
    expect(assets[3]).toMatchObject({ currency: OFF_LIST.toLowerCase(), decimals: 18 });
  });

  it('mock mode: the platform recipient has its balances waiting in the seeded coins’ pairs, and the indexer’s rows give both shares', () => {
    const fb = mockCoinAdmin.feeBalances();
    expect(new Set(fb.map((r) => r.kind))).toEqual(new Set(['platform', 'protocol']));
    expect(shareAssets(fb).map((a) => a.symbol)).toEqual(['ETH', 'USDC', 'cbBTC', 'BNKR', 'AAPLc']);
    expect(shareTotals(fb).platformCreditedUsd).toBeGreaterThan(0);
  });
});
