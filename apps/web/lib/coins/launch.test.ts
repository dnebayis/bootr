import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeAbiParameters, encodeErrorResult, getContractAddress, keccak256, toHex, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { coinLauncherAbi } from '../abi/coinLauncher.abi';
import { launchFactoryAbi } from '../abi/launchSuite';
import { minDevBuyOutFrom } from '../token-settings';
import { mineSalt, predictToken, SaltMiningError, suffixBytes } from '../vanity-salt';
import { COIN_LAUNCH_ERROR_NAMES, coinLaunchErrorsAbi, coinLaunchProblem, CoinLaunchRefused, coinRevertOf } from './errors';
import {
  COIN_ADDRESS_SUFFIX,
  coinLaunchContext,
  coinLaunchValue,
  coinStartSalt,
  coinTermsChanged,
  mineCoinSalt,
  MOCK_COIN_TERMS,
  mockCoinInitCodeHash,
  quoteCoinDevBuy,
  readCoinTerms,
  simulateCoinLaunch,
  suffixFromUint16,
  type CoinTerms,
} from './launch';
import { coinPins, coinViewPins, devBuyFields, toCoinTokenSettings, type CoinParams, type CoinSettingsInput } from './settings';

const CREATOR = '0x1111111111111111111111111111111111111111' as Address;
const LAUNCHER = '0x3333333333333333333333333333333333333333' as Address;
const FACTORY = '0x4444444444444444444444444444444444444444' as Address;
const DEPLOYER = '0x5555555555555555555555555555555555555555' as Address;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Address;
const INIT_HASH: Hex = keccak256(toHex('a coin’s init code'));
const DRAFT = '3f0e3d53-6b2a-4c53-9d0b-0d9a8a7b6c5d';

const BASE_SOL = readFileSync(fileURLToPath(new URL('../../../../packages/contracts/src/BootrLaunchBase.sol', import.meta.url)), 'utf8');
const FACTORY_SOL = readFileSync(fileURLToPath(new URL('../../../../packages/contracts/src/interfaces/ILaunchFactory.sol', import.meta.url)), 'utf8');

const terms: CoinTerms = { ...MOCK_COIN_TERMS, factory: FACTORY, tokenDeployer: DEPLOYER, launchFeeWei: 500_000_000_000_000n, factoryFeeWei: 100n, configVersion: 7n };

const input: CoinSettingsInput = {
  pair: zeroAddress,
  buyTaxPct: 1.5,
  sellTaxPct: 2,
  burnPct: 10,
  dividendsPct: 0,
  minDividendHolding: 10_000,
  rewards: [{ recipient: CREATOR, admin: CREATOR, pct: 100 }],
  sniperTax: true,
  editableMetadata: true,
  privacy: true,
};

const params = (over: Partial<CoinParams> = {}): CoinParams => ({ name: 'Quiet Ledger', symbol: 'QLED', image: 'https://img/x.png', metadata: '{"description":"x"}', context: coinLaunchContext(DRAFT), salt: coinStartSalt(DRAFT), devBuyWei: 0n, devBuyQuote: 0n, ...over });
const settings = (minDevBuyOut = 0n) => toCoinTokenSettings(input, 'https://bootr.fun/tokens/x.json', terms.bounds, coinPins({ ...terms, platformShareBps: terms.defaults.platformShareBps }, minDevBuyOut));

/** A revert as viem reports it from `writeContract` / `simulateContract`: the launch's error, wrapped. */
function reverted(errorName: string, args: readonly unknown[] = [], abi: Abi = coinLauncherAbi as Abi): ContractFunctionExecutionError {
  const data = encodeErrorResult({ abi, errorName, args: args as unknown[] });
  const inner = new ContractFunctionRevertedError({ abi: coinLauncherAbi as Abi, data, functionName: 'launch' });
  return new ContractFunctionExecutionError(inner, { abi: coinLauncherAbi as Abi, functionName: 'launch', args: [] });
}

/** `BootrLaunchBase._predictToken`, spelled out with viem's ABI encoder: the reference the miner must match. */
function reference(salt: Hex): Address {
  const inner = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [CREATOR, salt]));
  const scoped = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [LAUNCHER, inner]));
  return getContractAddress({ opcode: 'CREATE2', from: DEPLOYER, salt: scoped, bytecodeHash: INIT_HASH });
}

describe('the coin address suffix', () => {
  it('is the one Bootr’s launch factory checks', () => {
    expect(COIN_ADDRESS_SUFFIX).toBe('bbbb');
    expect(/TOKEN_ADDRESS_SUFFIX = 0x([0-9a-f]{4})/.exec(FACTORY_SOL)?.[1]).toBe(COIN_ADDRESS_SUFFIX);
    expect(suffixFromUint16(0xbbbb)).toBe('bbbb');
    expect(suffixFromUint16(0x00b1)).toBe('00b1');
    expect(suffixBytes('bbbb')).toEqual([0xbb, 0xbb]);
    expect(() => suffixBytes('bbb')).toThrow();
  });

  it('is mined: the address ends in bbbb, matches the launcher’s prediction, and is the same for the same draft', async () => {
    const mining = { launcher: LAUNCHER, tokenDeployer: DEPLOYER, creator: CREATOR, initCodeHash: INIT_HASH };
    const startSalt = coinStartSalt(DRAFT);
    const mined = await mineSalt({ ...mining, startSalt }, COIN_ADDRESS_SUFFIX);
    expect(mined.token.toLowerCase().endsWith('bbbb')).toBe(true);
    expect(reference(mined.salt)).toBe(mined.token);
    expect(predictToken(mining, mined.salt)).toBe(mined.token);
    expect(BigInt(mined.salt) - BigInt(startSalt)).toBe(BigInt(mined.attempts - 1));
    expect(await mineSalt({ ...mining, startSalt }, COIN_ADDRESS_SUFFIX)).toMatchObject({ salt: mined.salt, token: mined.token });
    // The same start mined for the other suffix lands elsewhere: the suffix is the miner's only difference.
    const other = await mineSalt({ ...mining, startSalt }, 'cccc');
    expect(other.token.toLowerCase().endsWith('cccc')).toBe(true);
    expect(other.salt).not.toBe(mined.salt);
  }, 120_000);

  it('gives up with a plain error that names the suffix', async () => {
    const mining = { launcher: LAUNCHER, tokenDeployer: DEPLOYER, creator: CREATOR, initCodeHash: INIT_HASH, startSalt: coinStartSalt('another') };
    await expect(mineSalt(mining, COIN_ADDRESS_SUFFIX, { maxAttempts: 3 })).rejects.toThrow(SaltMiningError);
    await expect(mineSalt(mining, COIN_ADDRESS_SUFFIX, { maxAttempts: 3 })).rejects.toThrow(/ending in bbbb.*Nothing was sent/);
  });

  it('reads the init code hash from the launcher, mines, and checks the result with predictToken', async () => {
    const calls: string[] = [];
    const client = {
      readContract: async (req: { functionName: string; args: readonly unknown[] }) => {
        calls.push(req.functionName);
        if (req.functionName === 'tokenInitCodeHash') return INIT_HASH;
        return reference((req.args[1] as CoinParams).salt);
      },
    };
    const mined = await mineCoinSalt({ client: client as never, launcher: LAUNCHER, tokenDeployer: DEPLOYER, creator: CREATOR, params: params(), settings: settings() });
    expect(calls).toEqual(['tokenInitCodeHash', 'predictToken']);
    expect(mined.token.toLowerCase().endsWith('bbbb')).toBe(true);
    // A launcher that predicts another address stops the launch before anything is signed.
    const lying = { readContract: async (req: { functionName: string }) => (req.functionName === 'tokenInitCodeHash' ? INIT_HASH : zeroAddress) };
    await expect(mineCoinSalt({ client: lying as never, launcher: LAUNCHER, tokenDeployer: DEPLOYER, creator: CREATOR, params: params(), settings: settings() })).rejects.toThrow(/Nothing was sent/);
  }, 120_000);

  it('mines for real in mock mode, from a hash of what the init code depends on', async () => {
    const s = settings();
    expect(mockCoinInitCodeHash(params(), s)).toBe(mockCoinInitCodeHash(params({ salt: `0x${'11'.repeat(32)}`, devBuyWei: 5n }), { ...s, privacy: false, buyTaxBps: 20_000 } as never));
    expect(mockCoinInitCodeHash(params(), s)).not.toBe(mockCoinInitCodeHash(params({ name: 'Other' }), s));
    expect(mockCoinInitCodeHash(params(), s)).not.toBe(mockCoinInitCodeHash(params(), { ...s, dividendBps: 500 }));
    const mined = await mineCoinSalt({ client: null, launcher: LAUNCHER, tokenDeployer: DEPLOYER, creator: CREATOR, params: params(), settings: s });
    expect(mined.token.toLowerCase().endsWith('bbbb')).toBe(true);
  }, 120_000);
});

describe('CoinParams and TokenSettings', () => {
  it('match the launcher’s structs field for field, in order', () => {
    const launch = coinLauncherAbi.find((e) => e.type === 'function' && e.name === 'launch')!;
    const [p, s] = launch.inputs as unknown as { components: readonly { name: string; type: string }[] }[];
    expect(p!.components.map((c) => `${c.type} ${c.name}`)).toEqual(['string name', 'string symbol', 'string image', 'string metadata', 'string context', 'bytes32 salt', 'uint256 devBuyWei', 'uint256 devBuyQuote']);
    expect(Object.keys(params())).toEqual(p!.components.map((c) => c.name));
    expect(Object.keys(settings())).toEqual(s!.components.map((c) => c.name));
    expect(s!.components.slice(-7).map((c) => `${c.type} ${c.name}`)).toEqual([
      'bool privacy',
      'string contractURI',
      'uint256 minDevBuyOut',
      'uint64 expectedConfigVersion',
      'uint256 maxLaunchFeeWei',
      'uint16 expectedAgentShareBps',
      'uint16 expectedPlatformShareBps',
    ]);
  });

  it('turn the form’s percents into the contract’s units', () => {
    const s = settings();
    expect(s).toMatchObject({ quoteToken: zeroAddress, buyTaxBps: 15_000, sellTaxBps: 20_000, burnBps: 1_000, dividendBps: 0, minDividendHolding: 0n, antiSnipe: true, metadataEditable: true, privacy: true });
    expect(s.rewards).toEqual([{ recipient: CREATOR, admin: CREATOR, bps: 10_000 }]);
    const withDividends = toCoinTokenSettings({ ...input, pair: USDC, dividendsPct: 20, minDividendHolding: 25_000, privacy: false }, 'u', terms.bounds, coinViewPins(3000));
    expect(withDividends).toMatchObject({ quoteToken: USDC, dividendBps: 2_000, minDividendHolding: 25_000n * 10n ** 18n, privacy: false });
    // Nothing left for creator funds: no rows go out (the launcher wants none then).
    expect(toCoinTokenSettings({ ...input, burnPct: 70 }, 'u', terms.bounds, coinViewPins(3000)).rewards).toEqual([]);
  });

  it('fill the pins from what the form showed, with no agent share', () => {
    const pins = coinPins({ configVersion: 7n, launchFeeWei: 500_000_000_000_000n, platformShareBps: 3000 }, 970n);
    expect(pins).toEqual({ minDevBuyOut: 970n, expectedConfigVersion: 7n, maxLaunchFeeWei: 500_000_000_000_000n, expectedAgentShareBps: 0, expectedPlatformShareBps: 3000 });
    expect(settings(970n)).toMatchObject(pins);
    expect(coinViewPins(2500)).toEqual({ minDevBuyOut: 0n, expectedConfigVersion: 0n, maxLaunchFeeWei: 0n, expectedAgentShareBps: 0, expectedPlatformShareBps: 2500 });
    // The dev buy's minimum is the quote less the slippage, never 0.
    expect(minDevBuyOutFrom(1_000_000n, 3)).toBe(970_000n);
  });

  it('carry at most one dev buy, and the ETH one alone adds to the value sent', () => {
    expect(devBuyFields({ kind: 'none' })).toEqual({ devBuyWei: 0n, devBuyQuote: 0n });
    expect(devBuyFields({ kind: 'eth', wei: 10n })).toEqual({ devBuyWei: 10n, devBuyQuote: 0n });
    expect(devBuyFields({ kind: 'paired', amount: 25_000_000n })).toEqual({ devBuyWei: 0n, devBuyQuote: 25_000_000n });
    expect(coinLaunchValue({ kind: 'none' }, terms)).toBe(500_000_000_000_100n);
    expect(coinLaunchValue({ kind: 'eth', wei: 10n ** 16n }, terms)).toBe(10n ** 16n + 500_000_000_000_100n);
    expect(coinLaunchValue({ kind: 'paired', amount: 25_000_000n }, terms)).toBe(500_000_000_000_100n);
  });

  it('use the launch context and start salt of the draft', () => {
    expect(JSON.parse(coinLaunchContext(DRAFT))).toEqual({ interface: 'Bootr', platform: 'bootr.fun', id: DRAFT });
    expect(coinStartSalt(DRAFT)).toBe(keccak256(toHex(DRAFT)));
  });
});

describe('the live terms', () => {
  it('are read from the launcher and from the factory it names', async () => {
    const asked: { address: Address; functionName: string }[][] = [];
    const client = {
      multicall: async ({ contracts }: { contracts: { address: Address; functionName: string }[] }) => {
        asked.push(contracts);
        if (asked.length === 1) return [FACTORY, '0x0000000000000000000000000000000000000400', 123n, [2500, CREATOR, 10_000, 50_000, 6], false, zeroAddress];
        return [
          9n,
          0n,
          {
            taxFeeBounds: { minimumBuyTaxRate: 1_000_000, maximumBuyTaxRate: 10_000_000, minimumSellTaxRate: 2_000_000, maximumSellTaxRate: 4_000_000 },
            protocolFeeConfiguration: { protocolTaxShare: 10_000_000, minimumProtocolFeeRate: 500_000, maximumProtocolFeeRate: 1_000_000, protocolFeeRecipient: CREATOR },
            antiSnipeConfiguration: { startTotalFeeRate: 99_000_000, windowSeconds: 20 },
            minimumDividendHoldingRequirement: 10_000n * 10n ** 18n,
          },
          DEPLOYER,
          0xbbbb,
          true,
          DEPLOYER,
        ];
      },
    };
    const t = await readCoinTerms(client as never, LAUNCHER);
    expect(asked[0]!.every((c) => c.address === LAUNCHER)).toBe(true);
    expect(asked[0]!.map((c) => c.functionName)).toEqual(['factory', 'hook', 'launchFeeWei', 'coinDefaults', 'paused', 'wrapperFactory']);
    expect(asked[1]!.every((c) => c.address === FACTORY)).toBe(true);
    expect(t).toMatchObject({ factory: FACTORY, tokenDeployer: DEPLOYER, suffix: 'bbbb', launchFeeWei: 123n, factoryFeeWei: 0n, configVersion: 9n, paused: false, launchesOpen: true, privacyOpen: false, devBuyOpen: true });
    expect(t.defaults).toEqual({ platformShareBps: 2500, platformRecipient: CREATOR, minTaxBps: 10_000, maxTaxBps: 50_000, maxRewardRows: 6 });
    expect(t.policy).toMatchObject({ protocolTaxShare: 0.1, minProtocolPct: 0.5, maxProtocolPct: 1, antiSnipeStartPct: 99, antiSnipeSeconds: 20, minDividendHolding: 10_000 });
    // The tax range both sides accept: the launcher's 1% to 5%, narrowed by the factory's 2% to 4% on sells.
    expect(t.bounds).toEqual({ minTaxBps: 20_000, maxTaxBps: 40_000, agentShareBps: 0, platformShareBps: 2500, maxRewardRows: 6 });
  });

  it('say what moved since the form showed them, and nothing when nothing did', () => {
    const shown = { launchFeeWei: terms.launchFeeWei, factoryFeeWei: terms.factoryFeeWei, configVersion: terms.configVersion, platformShareBps: terms.defaults.platformShareBps };
    expect(coinTermsChanged(shown, terms)).toBeNull();
    expect(coinTermsChanged(shown, { ...terms, launchFeeWei: 10n ** 15n })).toMatch(/launch fee is now 0\.001 ETH/);
    expect(coinTermsChanged(shown, { ...terms, factoryFeeWei: 10n ** 15n })).toMatch(/factory’s fee is now 0\.001 ETH/);
    expect(coinTermsChanged(shown, { ...terms, defaults: { ...terms.defaults, platformShareBps: 3500 } })).toMatch(/platform’s share changed to 35% \(it was 30%\)/);
    expect(coinTermsChanged(shown, { ...terms, configVersion: 8n })).toMatch(/launch settings changed/);
  });
});

describe('the launcher’s reverts in plain words', () => {
  it('has its own sentence for every custom error of the launcher and of the factory', () => {
    const names = [...new Set(coinLaunchErrorsAbi.map((e) => e.name))];
    expect(names.filter((n) => !COIN_LAUNCH_ERROR_NAMES.includes(n))).toEqual([]);
    // And none of them falls through to the generic sentence.
    for (const e of coinLauncherAbi.filter((x) => x.type === 'error')) {
      const args = e.inputs.map((i) => (i.type === 'address' ? CREATOR : i.type === 'string' ? 'name' : 1n));
      const problem = coinLaunchProblem(reverted(e.name, args));
      expect(problem?.code, e.name).toBe(e.name);
      expect(problem?.message, e.name).not.toMatch(/The launcher refuses this \(/);
    }
  });

  it('covers every error the contract source declares', () => {
    const declared = [...BASE_SOL.matchAll(/^\s*error (\w+)\(/gm)].map((m) => m[1]!);
    expect(declared.length).toBeGreaterThan(25);
    expect(declared.filter((n) => !COIN_LAUNCH_ERROR_NAMES.includes(n))).toEqual([]);
  });

  it('asks for a fresh read when a pin is stale, and names the numbers', () => {
    const stale = coinLaunchProblem(reverted('StaleConfig', [7n, 8n], launchFactoryAbi as Abi));
    expect(stale).toMatchObject({ code: 'StaleConfig', reread: true });
    expect(stale!.message).toMatch(/version 7 is now 8/);
    expect(coinLaunchProblem(reverted('LockedSharesChanged', [0, 3500]))).toMatchObject({ reread: true, message: expect.stringContaining('35%') });
    expect(coinLaunchProblem(reverted('LaunchFeeAboveMax', [10n ** 15n, 5n * 10n ** 14n]))!.message).toMatch(/now 0\.001 ETH, above the 0\.0005 ETH/);
    expect(coinLaunchProblem(reverted('StringTooLong', ['metadata', 5000n, 4096n]))).toMatchObject({ field: 'metadata', reread: false, message: expect.stringContaining('5000 bytes') });
  });

  it('names the pair, tells the two kinds of QuoteNotRegistered apart from nothing, and keeps privacy errors plain', () => {
    expect(coinLaunchProblem(reverted('QuoteBlocked', [USDC]), { pair: 'USDC' })!.message).toMatch(/^USDC is closed for new coins/);
    expect(coinLaunchProblem(reverted('QuoteNotRegistered', [USDC]), { pair: 'AAPLc' })!.message).toMatch(/^AAPLc is no longer offered/);
    expect(coinLaunchProblem(reverted('QuoteNotRegistered', [], launchFactoryAbi as Abi))!.code).toBe('QuoteNotRegistered');
    expect(coinLaunchProblem(reverted('DevBuyRouteMissing', [USDC]), { pair: 'USDC' })!.message).toMatch(/pay the dev buy in USDC/);
    const privacy = coinLaunchProblem(reverted('PrivacyUnavailable'))!;
    expect(privacy.message).toMatch(/Privacy is switched off for new coins right now/);
    expect(privacy.message).not.toMatch(/wrapper|hook|slot/i);
    expect(coinLaunchProblem(reverted('PrivacyAlreadyEnabled', [CREATOR, CREATOR]))!.message).toBe('This coin already has privacy switched on.');
    expect(coinLaunchProblem(reverted('NotCoinCreator'))!.message).toBe('Only the wallet that launched this coin can do this.');
  });

  it('uses no internal word in any sentence a creator can read', () => {
    for (const e of coinLaunchErrorsAbi) {
      const args = e.inputs.map((i) => (i.type === 'address' ? CREATOR : i.type === 'string' ? 'name' : i.type === 'bytes32' ? INIT_HASH : 1n));
      const message = coinLaunchProblem(reverted(e.name, args, [e] as Abi))!.message;
      expect(message, e.name).not.toMatch(/\b(wrapper|hook|slot|session key)\b/i);
    }
  });

  it('reads raw revert data, a slippage require string, and leaves a wallet rejection alone', () => {
    const raw = encodeErrorResult({ abi: coinLauncherAbi as Abi, errorName: 'TaxOutOfBounds' });
    expect(coinRevertOf(raw)).toEqual({ errorName: 'TaxOutOfBounds', args: [] });
    const slippage = encodeErrorResult({ abi: [{ type: 'error', name: 'Error', inputs: [{ type: 'string' }] }], errorName: 'Error', args: ['ERR_EXCEEDED_SLIPPAGE:minReturn not reached'] });
    const inner = new ContractFunctionRevertedError({ abi: coinLauncherAbi as Abi, data: slippage, functionName: 'launch' });
    expect(coinLaunchProblem(new ContractFunctionExecutionError(inner, { abi: coinLauncherAbi as Abi, functionName: 'launch', args: [] }))).toMatchObject({ code: 'DevBuyBelowMinimum', reread: true });
    expect(coinLaunchProblem(new Error('User rejected the request.'))).toBeNull();
    expect(coinLaunchProblem('0x')).toBeNull();
  });
});

describe('the simulation before the wallet is asked', () => {
  it('runs the launch as the creator with the exact arguments and value, and returns the coin', async () => {
    const seen: unknown[] = [];
    const client = { simulateContract: async (req: unknown) => (seen.push(req), { result: '0x00000000000000000000000000000000000Abbbb' as Address }) };
    const p = params({ devBuyWei: 10n ** 16n });
    const s = settings(970n);
    const token = await simulateCoinLaunch({ client: client as never, launcher: LAUNCHER, creator: CREATOR, params: p, settings: s, value: 123n });
    expect(token.toLowerCase().endsWith('bbbb')).toBe(true);
    expect(seen[0]).toMatchObject({ account: CREATOR, address: LAUNCHER, functionName: 'launch', args: [p, s], value: 123n });
  });

  it('turns a revert into CoinLaunchRefused with the launcher’s reason, and lets other failures through', async () => {
    const refusing = { simulateContract: async () => Promise.reject(reverted('EnforcedPause')) };
    await expect(simulateCoinLaunch({ client: refusing as never, launcher: LAUNCHER, creator: CREATOR, params: params(), settings: settings(), value: 0n })).rejects.toMatchObject({
      name: 'CoinLaunchRefused',
      problem: { code: 'EnforcedPause' },
    });
    const offline = { simulateContract: async () => Promise.reject(new Error('fetch failed')) };
    await expect(simulateCoinLaunch({ client: offline as never, launcher: LAUNCHER, creator: CREATOR, params: params(), settings: settings(), value: 0n })).rejects.toThrow('fetch failed');
  });

  it('quotes an ETH dev buy with a minimum of 1 and the ETH put in the wallet for the simulation only', async () => {
    const seen: { calls: { functionName: string; args: unknown[]; value?: bigint }[]; stateOverrides?: unknown[] }[] = [];
    const client = {
      simulateCalls: async (req: never) => {
        seen.push(req);
        return { results: [{ status: 'success', result: zeroAddress }, { status: 'success', result: 5_000_000n * 10n ** 18n }] };
      },
    };
    const out = await quoteCoinDevBuy({ client: client as never, launcher: LAUNCHER, creator: CREATOR, token: CREATOR, params: params({ devBuyWei: 10n ** 16n }), settings: settings(1n), value: 10n ** 16n });
    expect(out).toBe(5_000_000n * 10n ** 18n);
    expect(seen[0]!.calls.map((c) => c.functionName)).toEqual(['launch', 'balanceOf']);
    expect((seen[0]!.calls[0]!.args[1] as { minDevBuyOut: bigint }).minDevBuyOut).toBe(1n);
    expect(seen[0]!.stateOverrides).toEqual([{ address: CREATOR, balance: 10n ** 16n + 10n ** 18n }]);
  });

  it('quotes a dev buy in the paired token on the creator’s real balance, with the approval in front', async () => {
    const seen: { calls: { to: Address; functionName: string; args: unknown[] }[]; stateOverrides?: unknown[] }[] = [];
    const client = {
      simulateCalls: async (req: never) => {
        seen.push(req);
        return { results: [{ status: 'success', result: true }, { status: 'success', result: zeroAddress }, { status: 'success', result: 77n }] };
      },
    };
    const s = { ...settings(1n), quoteToken: USDC };
    const out = await quoteCoinDevBuy({ client: client as never, launcher: LAUNCHER, creator: CREATOR, token: CREATOR, params: params({ devBuyQuote: 25_000_000n }), settings: s, value: 0n });
    expect(out).toBe(77n);
    expect(seen[0]!.calls.map((c) => c.functionName)).toEqual(['approve', 'launch', 'balanceOf']);
    expect(seen[0]!.calls[0]).toMatchObject({ to: USDC, args: [LAUNCHER, 25_000_000n] });
    expect(seen[0]!.stateOverrides).toBeUndefined();
  });

  it('refuses to quote a launch that reverts', async () => {
    const client = { simulateCalls: async () => ({ results: [{ status: 'failure', error: reverted('DevBuyRouteMissing', [USDC]) }, { status: 'failure' }] }) };
    const quote = quoteCoinDevBuy({ client: client as never, launcher: LAUNCHER, creator: CREATOR, token: CREATOR, params: params({ devBuyWei: 1n }), settings: settings(1n), value: 1n, pairSymbol: 'USDC' });
    await expect(quote).rejects.toBeInstanceOf(CoinLaunchRefused);
    await expect(quote).rejects.toMatchObject({ problem: { code: 'DevBuyRouteMissing' } });
  });
});
