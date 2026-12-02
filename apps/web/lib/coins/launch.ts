/**
 * The moment a launch of a coin without an agent is prepared, with no React and no env so the form and the tests run the
 * same code (docs/design/private-launches.md sections 2.4 and 3.1):
 *
 * - `readCoinTerms`: every number the creator is shown and signs for, read from the launcher and from the factory it
 *   names (`factory()`): the launch fees, `coinDefaults()`, the factory's `configVersion()` and `taxPolicy()`, the
 *   address suffix, and whether launches and privacy are open.
 * - `coinTermsChanged`: what moved between the numbers the form showed and the ones read again right before signing.
 *   The pins are always made of what the form showed; when anything moved, nothing is signed.
 * - `mineCoinSalt`: the salt whose coin address ends in the factory's suffix (`bbbb`), checked with `predictToken`.
 * - `quoteCoinDevBuy`: what the dev buy delivers now, from a simulation of the launch itself (the pool does not exist
 *   before the launch, so no quoter can price it).
 * - `simulateCoinLaunch`: the launch as an `eth_call` from the creator's own wallet state, before the wallet is asked.
 */
import { erc20Abi, keccak256, toHex, type Address, type Hex, type PublicClient } from 'viem';
import { coinLauncherAbi } from '../abi/coinLauncher.abi';
import { launchFactoryAbi } from '../abi/launchSuite';
import { mineSalt, SaltMiningError, type MinedSalt } from '../vanity-salt';
import { CoinLaunchRefused, coinLaunchProblem } from './errors';
import { coinBounds, coinDefaultsFromTuple, taxPolicyFromTuple, type CoinDefaults, type CoinParams, type CoinTokenSettings, type DevBuyFunding, type TaxPolicy } from './settings';
import type { V5Bounds } from '../token-settings';

/** The low 16 bits every coin address on Bootr's launch factory carries (`TOKEN_ADDRESS_SUFFIX`). */
export const COIN_ADDRESS_SUFFIX = 'bbbb';

/** `TOKEN_ADDRESS_SUFFIX()` (a uint16) as the four hex digits an address ends in. */
export function suffixFromUint16(n: number): string {
  return (n & 0xffff).toString(16).padStart(4, '0');
}

// ------------------------------------------------------------------ the live terms

export type CoinTerms = {
  factory: Address;
  hook: Address;
  /** The factory's CREATE2 token deployer: what the salt is mined against. */
  tokenDeployer: Address;
  /** The address ending the factory checks, as four hex digits. */
  suffix: string;
  /** `launcher.launchFeeWei()`: paid with the launch, and signed as `maxLaunchFeeWei`. */
  launchFeeWei: bigint;
  /** `factory.nativeLaunchFee()`: the factory's own fee, part of the value sent. */
  factoryFeeWei: bigint;
  /** `factory.configVersion()`: signed as `expectedConfigVersion`. */
  configVersion: bigint;
  defaults: CoinDefaults;
  policy: TaxPolicy;
  bounds: V5Bounds;
  /** The launcher's `paused()`. */
  paused: boolean;
  /** The factory's `launchCreationEnabled()`. */
  launchesOpen: boolean;
  /** Whether a launch can carry privacy now (`wrapperFactory()` is set). */
  privacyOpen: boolean;
  /** Whether a dev buy can run at all (`factory.launchBuyAdapter()` is set). */
  devBuyOpen: boolean;
};

type TermsClient = Pick<PublicClient, 'multicall'>;

/** Two multicalls: the launcher (which names its factory), then the factory. Throws when either cannot be read. */
export async function readCoinTerms(client: TermsClient, launcher: Address): Promise<CoinTerms> {
  const l = { address: launcher, abi: coinLauncherAbi } as const;
  const [factory, hook, launchFeeWei, defaults, paused, wrapperFactory] = await client.multicall({
    allowFailure: false,
    contracts: [
      { ...l, functionName: 'factory' },
      { ...l, functionName: 'hook' },
      { ...l, functionName: 'launchFeeWei' },
      { ...l, functionName: 'coinDefaults' },
      { ...l, functionName: 'paused' },
      { ...l, functionName: 'wrapperFactory' },
    ],
  });
  const f = { address: factory, abi: launchFactoryAbi } as const;
  const [configVersion, factoryFeeWei, policyTuple, tokenDeployer, suffix, launchesOpen, buyAdapter] = await client.multicall({
    allowFailure: false,
    contracts: [
      { ...f, functionName: 'configVersion' },
      { ...f, functionName: 'nativeLaunchFee' },
      { ...f, functionName: 'taxPolicy' },
      { ...f, functionName: 'tokenDeployer' },
      { ...f, functionName: 'TOKEN_ADDRESS_SUFFIX' },
      { ...f, functionName: 'launchCreationEnabled' },
      { ...f, functionName: 'launchBuyAdapter' },
    ],
  });
  const d = coinDefaultsFromTuple(defaults);
  const policy = taxPolicyFromTuple(policyTuple);
  return {
    factory,
    hook,
    tokenDeployer,
    suffix: suffixFromUint16(suffix),
    launchFeeWei,
    factoryFeeWei,
    configVersion: BigInt(configVersion),
    defaults: d,
    policy,
    bounds: coinBounds(d, policy),
    paused,
    launchesOpen,
    privacyOpen: BigInt(wrapperFactory) !== 0n,
    devBuyOpen: BigInt(buyAdapter) !== 0n,
  };
}

/**
 * Mock mode's terms: the deploy script's defaults (packages/contracts/script/DeployCoinLauncher.s.sol) and the factory
 * policy of the design note (section 2.2). Never used against a chain.
 */
export const MOCK_COIN_TERMS: CoinTerms = (() => {
  const defaults: CoinDefaults = { platformShareBps: 3000, platformRecipient: '0x000000000000000000000000000000000000b007', minTaxBps: 10_000, maxTaxBps: 50_000, maxRewardRows: 6 };
  const policy: TaxPolicy = {
    minBuyTaxBps: 10_000,
    maxBuyTaxBps: 100_000,
    minSellTaxBps: 10_000,
    maxSellTaxBps: 100_000,
    protocolTaxShare: 0.1,
    minProtocolPct: 0.5,
    maxProtocolPct: 1,
    protocolRecipient: '0x000000000000000000000000000000000000b007',
    antiSnipeStartPct: 99,
    antiSnipeSeconds: 20,
    minDividendHolding: 10_000,
  };
  return {
    factory: '0x00000000000000000000000000000000000fac70',
    hook: '0x0000000000000000000000000000000000000400',
    tokenDeployer: '0x000000000000000000000000000000000000de91',
    suffix: COIN_ADDRESS_SUFFIX,
    launchFeeWei: 0n,
    factoryFeeWei: 0n,
    configVersion: 1n,
    defaults,
    policy,
    bounds: coinBounds(defaults, policy),
    paused: false,
    launchesOpen: true,
    privacyOpen: true,
    devBuyOpen: true,
  };
})();

/** What `launch` must carry: an ETH dev buy, the launcher's fee and the factory's own. A paired dev buy sends no ETH. */
export function coinLaunchValue(buy: DevBuyFunding, terms: Pick<CoinTerms, 'launchFeeWei' | 'factoryFeeWei'>): bigint {
  return (buy.kind === 'eth' ? buy.wei : 0n) + terms.launchFeeWei + terms.factoryFeeWei;
}

/**
 * What changed between the numbers the creator was shown and the ones just read, in plain words; null when nothing that
 * is signed for moved. The form asks again instead of signing numbers the creator never saw.
 */
export function coinTermsChanged(shown: Pick<CoinTerms, 'launchFeeWei' | 'factoryFeeWei' | 'configVersion'> & { platformShareBps: number }, live: CoinTerms): string | null {
  const eth = (wei: bigint) => `${Number(wei) / 1e18} ETH`;
  const again = 'Check the numbers and press Launch again.';
  if (live.launchFeeWei !== shown.launchFeeWei) return `The launch fee is now ${eth(live.launchFeeWei)} (it was ${eth(shown.launchFeeWei)}). ${again}`;
  if (live.factoryFeeWei !== shown.factoryFeeWei) return `The launch factory’s fee is now ${eth(live.factoryFeeWei)} (it was ${eth(shown.factoryFeeWei)}). ${again}`;
  if (live.defaults.platformShareBps !== shown.platformShareBps) return `The platform’s share changed to ${live.defaults.platformShareBps / 100}% (it was ${shown.platformShareBps / 100}%). ${again}`;
  if (live.configVersion !== shown.configVersion) return `The launch settings changed since this page read them. ${again}`;
  return null;
}

// ------------------------------------------------------------------ the salt

/**
 * Mock mode's stand-in for `launcher.tokenInitCodeHash(p, s)`: a hash of what the real one depends on (the texts, the
 * contract URI, whether metadata stays editable and whether dividends are on). The mining is real, so a mock coin's
 * address ends in `bbbb` too.
 */
export function mockCoinInitCodeHash(p: Pick<CoinParams, 'name' | 'symbol' | 'image' | 'metadata' | 'context'>, s: Pick<CoinTokenSettings, 'contractURI' | 'metadataEditable' | 'dividendBps'>): Hex {
  return keccak256(toHex(JSON.stringify([p.name, p.symbol, p.image, p.metadata, p.context, s.contractURI, s.metadataEditable, s.dividendBps > 0])));
}

/**
 * The whole salt step: reads `tokenInitCodeHash(p, s)` once (or the mock stand-in when `client` is null), counts the
 * salt up from `params.salt` until the coin's address ends in `suffix`, and checks the result with
 * `predictToken(creator, p, s)`. A mismatch with the chain throws instead of sending a launch that reverts.
 */
export async function mineCoinSalt({
  client,
  launcher,
  tokenDeployer,
  creator,
  params,
  settings,
  suffix = COIN_ADDRESS_SUFFIX,
  signal,
  onProgress,
}: {
  client: Pick<PublicClient, 'readContract'> | null;
  launcher: Address;
  tokenDeployer: Address;
  creator: Address;
  params: CoinParams;
  settings: CoinTokenSettings;
  suffix?: string;
  signal?: AbortSignal;
  onProgress?: (attempts: number) => void;
}): Promise<MinedSalt> {
  const initCodeHash = client
    ? await client.readContract({ address: launcher, abi: coinLauncherAbi, functionName: 'tokenInitCodeHash', args: [params, settings] })
    : mockCoinInitCodeHash(params, settings);
  const mined = await mineSalt({ launcher, tokenDeployer, creator, initCodeHash, startSalt: params.salt }, suffix, { signal, onProgress });
  if (client) {
    const onChain = await client.readContract({ address: launcher, abi: coinLauncherAbi, functionName: 'predictToken', args: [creator, { ...params, salt: mined.salt }, settings] });
    if (onChain.toLowerCase() !== mined.token.toLowerCase()) {
      throw new SaltMiningError(`The launcher predicts ${onChain} for this salt, not ${mined.token}. Nothing was sent: try again in a moment.`, mined.attempts);
    }
  }
  return mined;
}

// ------------------------------------------------------------------ the dev buy quote and the last check

/**
 * The coins the dev buy delivers if the launch went out now (raw, 18 decimals): the launch itself, simulated from the
 * creator (`eth_simulateV1`) with any minimum above 0 replaced by 1, then the creator's balance of the predicted coin.
 * An ETH dev buy gets the ETH put in the creator's wallet for the simulation only; a dev buy paid in the paired token
 * runs on the creator's real balance, with the approval simulated in front of the launch. Throws `CoinLaunchRefused`
 * when the launch itself reverts, and a plain `Error` when the RPC cannot simulate.
 */
export async function quoteCoinDevBuy({
  client,
  launcher,
  creator,
  token,
  params,
  settings,
  value,
  pairSymbol,
}: {
  client: Pick<PublicClient, 'simulateCalls'>;
  launcher: Address;
  creator: Address;
  /** The predicted coin (the mined salt's address). */
  token: Address;
  params: CoinParams;
  settings: CoinTokenSettings;
  value: bigint;
  pairSymbol?: string | null;
}): Promise<bigint> {
  const launch = { to: launcher, abi: coinLauncherAbi, functionName: 'launch', args: [params, { ...settings, minDevBuyOut: 1n }], value } as const;
  const balance = { to: token, abi: erc20Abi, functionName: 'balanceOf', args: [creator] } as const;
  const paired = params.devBuyQuote > 0n;
  const { results } = paired
    ? await client.simulateCalls({ account: creator, calls: [{ to: settings.quoteToken, abi: erc20Abi, functionName: 'approve', args: [launcher, params.devBuyQuote] }, launch, balance] })
    : await client.simulateCalls({ account: creator, stateOverrides: [{ address: creator, balance: value + 10n ** 18n }], calls: [launch, balance] });
  const launched = results[paired ? 1 : 0];
  const read = results[paired ? 2 : 1];
  if (launched?.status !== 'success') {
    const problem = coinLaunchProblem(launched?.error, { devBuy: true, pair: pairSymbol ?? null });
    throw new CoinLaunchRefused(problem ?? { code: 'reverted', message: 'The launch would revert, so the dev buy cannot be quoted. Nothing was sent.', reread: false });
  }
  if (read?.status !== 'success') throw new Error('The dev buy could not be quoted.');
  return read.result as bigint;
}

/** Mock mode's stand-in quote: about 500 M coins per ETH, the order of a fresh pool; a paired dev buy at the same rate per unit. */
export function mockCoinDevBuyQuote(buy: DevBuyFunding, pairDecimals: number): bigint {
  if (buy.kind === 'eth') return buy.wei * 500_000_000n;
  if (buy.kind === 'paired') return (buy.amount * 10n ** BigInt(18 - Math.min(pairDecimals, 18))) * 200_000n;
  return 0n;
}

/**
 * The launch exactly as the wallet will send it, run as an `eth_call` from the creator against the chain as it is (real
 * balances, real approvals): a launch that would revert stops here, in words, before the wallet asks anything. Throws
 * `CoinLaunchRefused` for a revert; any other error (the RPC, the network) is thrown as it came.
 */
export async function simulateCoinLaunch({
  client,
  launcher,
  creator,
  params,
  settings,
  value,
  pairSymbol,
}: {
  client: Pick<PublicClient, 'simulateContract'>;
  launcher: Address;
  creator: Address;
  params: CoinParams;
  settings: CoinTokenSettings;
  value: bigint;
  pairSymbol?: string | null;
}): Promise<Address> {
  try {
    const { result } = await client.simulateContract({ account: creator, address: launcher, abi: coinLauncherAbi, functionName: 'launch', args: [params, settings], value });
    return result;
  } catch (e) {
    const problem = coinLaunchProblem(e, { devBuy: params.devBuyWei > 0n || params.devBuyQuote > 0n, pair: pairSymbol ?? null });
    if (problem) throw new CoinLaunchRefused(problem);
    throw e;
  }
}

/** The launch context string: the same shape the agent launch writes, so one draft id names the launch everywhere. */
export function coinLaunchContext(draftId: string): string {
  return JSON.stringify({ interface: 'Bootr', platform: 'bootr.fun', id: draftId });
}

/** Where the salt counting starts: one draft always mines the same salt. */
export function coinStartSalt(draftId: string): Hex {
  return keccak256(toHex(draftId));
}
