/**
 * Shared by the programs of the local rehearsal (scripts/local-fork/README.md at the repository root): the local node,
 * the test accounts, the contracts' ABIs from the build artifacts, sending and reading, and the list of checks a run
 * ends with.
 *
 * Local only. Every program here sends to one RPC url, `LOCAL_FORK_RPC_URL`, and `localRpcUrl` refuses anything that
 * is not a node on this machine. The only keys are the ten accounts of the node's well-known test mnemonic, which
 * every local node ships with; a real wallet (the admin, the treasury, a token holder) is only ever impersonated on
 * the local node, which needs no key.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeEventLog,
  http,
  keccak256,
  type Abi,
  type Account,
  type Address,
  type Hex,
  type Log,
  type TransactionReceipt,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { base } from 'viem/chains';

/** The repository root (this file is apps/supervisor/scripts/local-fork/lib.ts). */
export const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** True for an http url of a node on this machine. */
export function isLocalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'ws:') && LOCAL_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/** `LOCAL_FORK_RPC_URL`, refused unless it is a node on this machine: nothing here may reach a real network. */
export function localRpcUrl(): string {
  const url = (process.env.LOCAL_FORK_RPC_URL ?? '').trim();
  if (!url) throw new Error('LOCAL_FORK_RPC_URL is not set');
  if (!isLocalUrl(url)) throw new Error('LOCAL_FORK_RPC_URL is not a node on this machine (http://127.0.0.1:<port>): refusing to run');
  return url;
}

/** The directory the run keeps its records in (`LOCAL_FORK_DIR`). */
export function stateDir(): string {
  const dir = (process.env.LOCAL_FORK_DIR ?? '').trim();
  if (!dir) throw new Error('LOCAL_FORK_DIR is not set');
  return dir;
}

const jsonReplacer = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, jsonReplacer, 2)}\n`);
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** What scripts/local-fork/deploy.sh records (`deployment.json`). */
export interface Deployment {
  chainId: number;
  rpcUrl: string;
  forkBlock: number;
  /** The block of the first transaction of the deploy: where an indexer starts. */
  deployBlock: number;
  deployer: Address;
  admin: Address;
  treasury: Address;
  factory: Address;
  hook: Address;
  feeEscrow: Address;
  tokenDeployer: Address;
  dividendClaimHelper: Address;
  dividendImplementation: Address;
  dividendDeployer: Address;
  launchValidation: Address;
  announcementRegistry: Address;
  launchBuyAdapter: Address;
  coinLauncher: Address;
  coinLauncherBlock: number;
  wrapperFactory: Address;
  privacyVault: Address;
  sourceFactory: Address;
  gas: Record<string, string>;
}

export const deployment = (): Deployment => readJson<Deployment>(join(stateDir(), 'deployment.json'));

// ---------------------------------------------------------------------------
// Base mainnet addresses the scenario uses (all read on the fork, none of them Bootr's)
// ---------------------------------------------------------------------------

export const NATIVE: Address = '0x0000000000000000000000000000000000000000';
export const DEAD: Address = '0x000000000000000000000000000000000000dEaD';
export const POOL_MANAGER: Address = '0x498581fF718922c3f8e6A244956aF099B2652b2b';
export const UNIVERSAL_ROUTER: Address = '0x6fF5693b99212Da76ad316178A184AB56D299b43';
export const PERMIT2: Address = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
export const WETH: Address = '0x4200000000000000000000000000000000000006';
export const USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const CBBTC: Address = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';
/** AAPLc, a Base-native stock token (its code is the single byte 0xef; the chain itself answers calls to it). */
export const STOCK: Address = '0xb200000000000000000000C2e324d24d7eEcd1fb';
export const CHAINLINK_ETH_USD: Address = '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70';

// ---------------------------------------------------------------------------
// Accounts: the local node's well-known test mnemonic, nothing else
// ---------------------------------------------------------------------------

/** The mnemonic every local development node ships with. Its accounts hold nothing of value on any real network. */
export const TEST_MNEMONIC = 'test test test test test test test test test test test junk';

export const testAccount = (index: number) => mnemonicToAccount(TEST_MNEMONIC, { addressIndex: index });

/** Who plays what in the rehearsal, by index in the test mnemonic. */
export const ROLES = {
  deployer: 0,
  creator: 1,
  trader: 2,
  holder: 3,
  stranger: 4,
  /** Index 5 is left alone: the local node uses it as the activation admin of the chain's native-token precompiles. */
  rewardRow: 6,
  priceUpdater: 7,
  secondCreator: 8,
  browser: 9,
} as const;
export type Role = keyof typeof ROLES;

export const who = (role: Role) => testAccount(ROLES[role]);

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export function clients() {
  const url = localRpcUrl();
  const transport = http(url, { timeout: 120_000 });
  const chain = { ...base, rpcUrls: { default: { http: [url] } } };
  const pub = createPublicClient({ chain, transport, pollingInterval: 100, cacheTime: 0 });
  const test = createTestClient({ chain, transport, mode: 'anvil' });
  const walletOf = (account: Account | Address) => createWalletClient({ chain, transport, account });
  return { url, chain, pub, test, walletOf };
}
export type Clients = ReturnType<typeof clients>;

// ---------------------------------------------------------------------------
// ABIs, from the build artifacts: what would be deployed is what is called
// ---------------------------------------------------------------------------

function artifactAbi(path: string): Abi {
  try {
    return readJson<{ abi: Abi }>(join(ROOT, path)).abi;
  } catch {
    throw new Error(`${path} is missing: build packages/launch-factory and packages/contracts first (scripts/local-fork/README.md)`);
  }
}

export const abis = {
  get launcher() {
    return artifactAbi('packages/contracts/out/BootrCoinLauncher.sol/BootrCoinLauncher.json');
  },
  get factory() {
    return artifactAbi('packages/launch-factory/out/TaxRWAERC20LaunchpadFactory.sol/TaxRWAERC20LaunchpadFactory.json');
  },
  get hook() {
    return artifactAbi('packages/launch-factory/out/TaxLaunchHook.sol/TaxLaunchHook.json');
  },
  get escrow() {
    return artifactAbi('packages/launch-factory/out/FeeEscrow.sol/FeeEscrow.json');
  },
  get token() {
    return artifactAbi('packages/launch-factory/out/TaxLaunchToken.sol/TaxLaunchToken.json');
  },
  get dividend() {
    return artifactAbi('packages/launch-factory/out/TaxDividend.sol/TaxDividend.json');
  },
};

// ---------------------------------------------------------------------------
// Checks: what a run proves, one line each
// ---------------------------------------------------------------------------

export type Outcome = 'passed' | 'failed' | 'not possible on a fork';
export interface Check {
  item: string;
  outcome: Outcome;
  /** The number that proves it (gas, amounts, shares). */
  proof: string;
}

const recorded: Check[] = [];

export function check(item: string, ok: boolean, proof: string): boolean {
  recorded.push({ item, outcome: ok ? 'passed' : 'failed', proof });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${item}: ${proof}`);
  return ok;
}

/** Something a local fork cannot do, said as it is: never counted as a pass, never as a failure of the run. */
export function notPossible(item: string, proof: string): void {
  recorded.push({ item, outcome: 'not possible on a fork', proof });
  console.log(`n/a   ${item}: ${proof}`);
}

export const checks = (): readonly Check[] => recorded;
export const failures = (): number => recorded.filter((c) => c.outcome === 'failed').length;

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/** The shortest true name of why a call reverted: the custom error with its arguments, else viem's short message. */
export function revertReason(err: unknown): string {
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      const name = reverted.data?.errorName;
      if (name) return `${name}(${(reverted.data?.args ?? []).map(String).join(', ')})`;
      if (reverted.signature) return `unknown custom error ${reverted.signature}${reverted.raw && reverted.raw.length > 10 ? ` data ${reverted.raw}` : ''}`;
      return reverted.shortMessage;
    }
    return err.shortMessage;
  }
  return err instanceof Error ? err.message : String(err);
}

export interface Call {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
  value?: bigint;
}

/** Send one transaction from `from` (a test account, or an address impersonated on the local node), wait, and require success. */
export async function send(c: Clients, from: Account | Address, call: Call): Promise<TransactionReceipt> {
  const wallet = c.walletOf(from);
  let hash: Hex;
  try {
    hash = await wallet.writeContract({ ...call, args: call.args ?? [], chain: c.chain, account: wallet.account! } as never);
  } catch (err) {
    throw new Error(`${call.functionName} was refused: ${revertReason(err)}`);
  }
  const receipt = await c.pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${call.functionName} reverted on chain (${hash})`);
  return receipt;
}

/** Where a transaction is to sit in a block that several share: the node orders a block by the tip each one pays. */
export type Place = 'first' | 'last' | 'anywhere';
const GWEI = 1_000_000_000n;
const TIP: Record<Place, bigint> = { first: 5n * GWEI, anywhere: GWEI, last: GWEI / 1000n };

/**
 * Hand one transaction to the node without waiting for it: for several transactions that are to share a block (the
 * node's automine is off meanwhile). The gas limit is given, so nothing is estimated against a state that is about to
 * change. `place` puts it ahead of or behind the others of the block.
 */
export async function submit(c: Clients, from: Account, call: Call, place: Place = 'anywhere'): Promise<Hex> {
  const wallet = c.walletOf(from);
  return wallet.writeContract({ ...call, args: call.args ?? [], chain: c.chain, account: from, gas: 8_000_000n, maxPriorityFeePerGas: TIP[place], maxFeePerGas: 10n * GWEI } as never);
}

/** Mine empty blocks until the chain is at `block` (all at the time of the block before them, as on a fast chain). */
export async function mineUntil(c: Clients, block: bigint): Promise<bigint> {
  const now = await c.pub.getBlockNumber();
  if (block > now) await c.test.mine({ blocks: Number(block - now), interval: 0 });
  return c.pub.getBlockNumber();
}

/** Simulate a call that must revert, and say why it did; null when it would have gone through. */
export async function revertOf(c: Clients, from: Account | Address, call: Call): Promise<string | null> {
  try {
    await c.pub.simulateContract({ ...call, args: call.args ?? [], account: typeof from === 'string' ? from : from.address } as never);
    return null;
  } catch (err) {
    return revertReason(err);
  }
}

export async function read<T>(c: Clients, call: Omit<Call, 'value'> & { blockNumber?: bigint }): Promise<T> {
  return (await c.pub.readContract({ ...call, args: call.args ?? [] } as never)) as T;
}

/** Run `fn` as a real address, impersonated on the local node (no key exists here for it). */
export async function impersonating<T>(c: Clients, address: Address, fn: () => Promise<T>): Promise<T> {
  await c.test.impersonateAccount({ address });
  try {
    return await fn();
  } finally {
    await c.test.stopImpersonatingAccount({ address });
  }
}

/** Chain time of the latest block, in seconds. */
export async function chainTime(c: Clients): Promise<bigint> {
  return (await c.pub.getBlock({ blockTag: 'latest' })).timestamp;
}

/** Move chain time forward by `seconds` and mine one block at the new time. */
export async function advance(c: Clients, seconds: number): Promise<void> {
  await c.test.increaseTime({ seconds });
  await c.test.mine({ blocks: 1 });
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

export interface Decoded {
  address: Address;
  eventName: string;
  args: Record<string, unknown>;
  logIndex: number;
}

/** The logs of `receipt` that `address` emitted and `abi` knows, decoded, in log order. */
export function eventsOf(receipt: { logs: readonly Log[] }, address: Address, abi: Abi): Decoded[] {
  const out: Decoded[] = [];
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== address.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi, data: l.data, topics: l.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
      out.push({ address: l.address, eventName: ev.eventName, args: ev.args ?? {}, logIndex: Number(l.logIndex) });
    } catch {
      // an event of this contract the ABI does not name
    }
  }
  return out.sort((a, b) => a.logIndex - b.logIndex);
}

export const lower = <T extends string>(s: T) => s.toLowerCase() as T;
export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** `a * b / d`, rounded down: the hook's `Math.mulDiv`. */
export const mulDiv = (a: bigint, b: bigint, d: bigint) => (a * b) / d;

// ---------------------------------------------------------------------------
// The address suffix: what the web does before a creator signs
// ---------------------------------------------------------------------------

const hexToBytes = (hex: string) => Uint8Array.from(Buffer.from(hex.replace(/^0x/, ''), 'hex'));

/**
 * A salt for which the coin's address ends in `bbbb`: one `tokenInitCodeHash` read, then local hashing until
 * `CREATE2(tokenDeployer, keccak(launcher, keccak(creator, salt)), initCodeHash)` carries the suffix (65,536 tries on
 * average). `seed` only makes two searches differ.
 */
export function mineSalt(a: { launcher: Address; creator: Address; tokenDeployer: Address; initCodeHash: Hex; seed: number }): { salt: Hex; token: Address; tries: number } {
  const inner = new Uint8Array(64);
  inner.set(hexToBytes(a.creator), 12);
  const outer = new Uint8Array(64);
  outer.set(hexToBytes(a.launcher), 12);
  const create2 = new Uint8Array(85);
  create2[0] = 0xff;
  create2.set(hexToBytes(a.tokenDeployer), 1);
  create2.set(hexToBytes(a.initCodeHash), 53);
  const salt = new Uint8Array(32);
  new DataView(salt.buffer).setUint32(0, a.seed);
  const counter = new DataView(salt.buffer, 24, 8);
  for (let i = 0; i < 20_000_000; i++) {
    counter.setBigUint64(0, BigInt(i));
    inner.set(salt, 32);
    outer.set(keccak256(inner, 'bytes'), 32);
    create2.set(keccak256(outer, 'bytes'), 21);
    const digest = keccak256(create2, 'bytes');
    if (digest[30] === 0xbb && digest[31] === 0xbb) {
      return { salt: `0x${Buffer.from(salt).toString('hex')}`, token: `0x${Buffer.from(digest.slice(12)).toString('hex')}` as Address, tries: i + 1 };
    }
  }
  throw new Error('no salt found for the bbbb suffix');
}
