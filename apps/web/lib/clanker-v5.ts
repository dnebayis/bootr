/**
 * Clanker v5 launch helpers, with no React and no env so the form, the agent launch API and the tests run the same code
 * (docs/design/clanker-v5-migration.md sections 1 and 7).
 *
 * **Salt mining.** Clanker v5 refuses a launch whose token address does not end in `cccc`
 * (`InvalidTokenAddressSuffix`). The token is created with CREATE2 from Clanker's token deployer:
 * `address = create2(tokenDeployer, scopedSalt, initCodeHash)` with
 * `scopedSalt = keccak256(abi.encode(launcher, keccak256(abi.encode(creator, salt))))` (`BootrClankerLauncherV5.scopedSalt`)
 * and `initCodeHash = launcher.tokenInitCodeHash(params)`, which does not depend on the salt. So the hash is read once
 * and the salt is counted up locally until the address ends in `cccc`, the way clanker-sdk's `vanity.ts` does it: about
 * 65,536 tries on average (1 in 16^4). `launcher.predictToken(creator, params)` checks the result on chain.
 */
import { keccak256, toHex, type Address, type ContractFunctionArgs, type Hex, type PublicClient } from 'viem';
import { clankerLauncherV5Abi } from './abi/clankerLauncherV5.abi';
import { MAX_MINING_ATTEMPTS, mineSalt, predictToken, SaltMiningError, type MinedSalt, type MiningInput } from './vanity-salt';

/** What Clanker's factory checks: the low 16 bits of the token address. */
export const TOKEN_SUFFIX = 'cccc';

export { MAX_MINING_ATTEMPTS, SaltMiningError, type MinedSalt, type MiningInput };

/** Clanker v5 supply: 1,000,000,000 coins of 18 decimals (`factory.launchSupply()`, read on Base on 2026-11-10). */
export const CLANKER_V5_SUPPLY = 1_000_000_000;

/**
 * The opening tick Clanker set for native-ETH launches (`factory.quoteConfig(0x0).startTickToken0Frame`, read on Base on
 * 2026-11-10): about 1.86 ETH of market cap. Clanker moves it with the ETH price; the form reads the live value.
 */
export const FALLBACK_V5_START_TICK = -201_000;

/** Market cap in ETH at an opening tick (the tick in the frame where the coin is token0: 1.0001^tick ETH per coin). */
export function openingCapEth(startTick: number, supply = CLANKER_V5_SUPPLY): number {
  return Math.pow(1.0001, startTick) * supply;
}

/** The factory reads the form and the API need (`IClankerV5Factory`). */
export const clankerV5FactoryAbi = [
  {
    type: 'function',
    name: 'quoteConfig',
    stateMutability: 'view',
    inputs: [{ name: 'quoteToken', type: 'address' }],
    outputs: [
      { name: 'registered', type: 'bool' },
      { name: 'quoteDecimals', type: 'uint8' },
      { name: 'startTickToken0Frame', type: 'int24' },
    ],
  },
  { type: 'function', name: 'nativeLaunchFee', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'tokenDeployer', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  /** Bumped by every Clanker policy, tick-spacing or native-fee change; the creator pins it (`expectedConfigVersion`). */
  { type: 'function', name: 'configVersion', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint64' }] },
  /** Clanker's guard, reached through the launcher when the pinned version is not the live one. */
  {
    type: 'error',
    name: 'StaleConfig',
    inputs: [
      { name: 'expectedConfigVersion', type: 'uint64' },
      { name: 'actualConfigVersion', type: 'uint64' },
    ],
  },
  { type: 'error', name: 'InvalidTokenAddressSuffix', inputs: [{ name: 'predictedToken', type: 'address' }] },
  { type: 'error', name: 'LaunchSaltUsed', inputs: [{ name: 'scopedSalt', type: 'bytes32' }] },
  { type: 'error', name: 'LaunchCreationDisabled', inputs: [] },
] as const;

/** The token address a launch with `salt` creates (what `launcher.predictToken(creator, params)` returns). */
export function predictV5Token(input: Omit<MiningInput, 'startSalt'>, salt: Hex): Address {
  return predictToken(input, salt);
}

/**
 * Counts the salt up from `startSalt` until the token address ends in `cccc` (`mineSalt` in lib/vanity-salt.ts, which
 * holds the loop): slices of about 12 ms with a yield between them, a `SaltMiningError` after `maxAttempts` or an abort.
 */
export function mineV5Salt(
  input: MiningInput,
  opts: { maxAttempts?: number; signal?: AbortSignal; onProgress?: (attempts: number) => void } = {},
): Promise<MinedSalt> {
  return mineSalt(input, TOKEN_SUFFIX, opts);
}

/** `LaunchParams` as the v5 launcher takes them (the same struct as the other two launchers). */
export type V5LaunchParams = ContractFunctionArgs<typeof clankerLauncherV5Abi, 'view', 'tokenInitCodeHash'>[0];
/** The launcher's `TokenSettings` (`lib/token-settings.ts` builds it from the form or the agent API). */
export type V5TokenSettingsArg = ContractFunctionArgs<typeof clankerLauncherV5Abi, 'view', 'tokenInitCodeHash'>[1];

/**
 * Mock mode's stand-in for `launcher.tokenInitCodeHash(params, settings)`: no chain to ask, so a hash of what the real
 * one depends on (name, symbol, metadata, image, context, the contract URI and whether metadata stays editable, which
 * changes the token's init code). The mining is real, so a mock v5 coin's address ends in `cccc`.
 */
export function mockInitCodeHash(
  p: Pick<V5LaunchParams, 'name' | 'symbol' | 'metadata' | 'image' | 'context'>,
  s: Pick<V5TokenSettingsArg, 'contractURI' | 'metadataEditable'>,
): Hex {
  return keccak256(toHex(JSON.stringify([p.name, p.symbol, p.metadata, p.image, p.context, s.contractURI, s.metadataEditable])));
}

/**
 * The whole salt step of a v5 launch: reads `launcher.tokenInitCodeHash(params, settings)` once (or the mock stand-in
 * when `client` is null), mines from `params.salt`, and checks the result with `launcher.predictToken(creator, params,
 * settings)`. The returned salt goes into `params.salt`; a mismatch with the chain throws rather than sending a launch
 * that reverts.
 */
export async function mineLaunchSalt({
  client,
  launcher,
  tokenDeployer,
  creator,
  params,
  settings,
  signal,
  onProgress,
}: {
  client: Pick<PublicClient, 'readContract'> | null;
  launcher: Address;
  tokenDeployer: Address;
  creator: Address;
  params: V5LaunchParams;
  settings: V5TokenSettingsArg;
  signal?: AbortSignal;
  onProgress?: (attempts: number) => void;
}): Promise<MinedSalt> {
  const initCodeHash = client
    ? await client.readContract({ address: launcher, abi: clankerLauncherV5Abi, functionName: 'tokenInitCodeHash', args: [params, settings] })
    : mockInitCodeHash(params, settings);
  const mined = await mineV5Salt({ launcher, tokenDeployer, creator, initCodeHash, startSalt: params.salt }, { signal, onProgress });
  if (client) {
    const onChain = await client.readContract({ address: launcher, abi: clankerLauncherV5Abi, functionName: 'predictToken', args: [creator, { ...params, salt: mined.salt }, settings] });
    if (onChain.toLowerCase() !== mined.token.toLowerCase()) {
      throw new SaltMiningError(`The launcher predicts ${onChain} for this salt, not ${mined.token}. Nothing was sent: try again in a moment.`, mined.attempts);
    }
  }
  return mined;
}
