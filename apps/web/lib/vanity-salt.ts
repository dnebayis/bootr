/**
 * Salt mining for a coin address with a fixed ending, with no React and no env so the forms, the agent launch API and
 * the tests run the same code.
 *
 * A launch factory that checks the low 16 bits of every new coin's address refuses a launch whose address does not end
 * in its suffix. The coin is created with CREATE2 from the factory's token deployer:
 * `address = create2(tokenDeployer, scopedSalt, initCodeHash)` with
 * `scopedSalt = keccak256(abi.encode(launcher, keccak256(abi.encode(creator, salt))))` (the launcher's `scopedSalt`) and
 * `initCodeHash = launcher.tokenInitCodeHash(params)`, which does not depend on the salt. So the hash is read once and
 * the salt is counted up locally until the address ends in the suffix: about 65,536 tries on average (1 in 16^4).
 * `launcher.predictToken(creator, params)` checks the result on chain.
 */
import { bytesToHex, getAddress, hexToBytes, keccak256, type Address, type Hex } from 'viem';

/** Tries before giving up: at 1 in 65,536 per try, 2 M tries fail about once in 10^13 launches. */
export const MAX_MINING_ATTEMPTS = 2_000_000;

/** Work between two yields to the event loop, so the page keeps painting (and a server keeps answering). */
const SLICE_MS = 12;
/** Tries between two looks at the clock. */
const CLOCK_EVERY = 256;

export type MiningInput = {
  /** The launcher: the factory's caller, which scopes the salt again. */
  launcher: Address;
  /** The factory's CREATE2 token deployer (`factory.tokenDeployer()`). */
  tokenDeployer: Address;
  /** The wallet that sends `launch` (`msg.sender`). */
  creator: Address;
  /** `launcher.tokenInitCodeHash(params)`. */
  initCodeHash: Hex;
  /** Where counting starts (the forms use `keccak256(draftId)`, so one draft always mines the same salt). */
  startSalt: Hex;
};

export type MinedSalt = { salt: Hex; token: Address; attempts: number; ms: number };

export class SaltMiningError extends Error {
  constructor(
    message: string,
    readonly attempts: number,
  ) {
    super(message);
    this.name = 'SaltMiningError';
  }
}

/** The two last bytes of an address from its four hex digits (`cccc`, `bbbb`). */
export function suffixBytes(suffix: string): [number, number] {
  if (!/^[0-9a-fA-F]{4}$/.test(suffix)) throw new Error(`a coin address suffix is four hex digits, got ${JSON.stringify(suffix)}`);
  return [parseInt(suffix.slice(0, 2), 16), parseInt(suffix.slice(2), 16)];
}

function addressInto(buf: Uint8Array, offset: number, a: Address) {
  buf.set(hexToBytes(a), offset);
}

/** Adds one to a 32-byte big-endian counter in place (wrapping at 2^256). */
function increment(buf: Uint8Array, offset: number) {
  for (let i = offset + 31; i >= offset; i--) {
    buf[i] = (buf[i]! + 1) & 0xff;
    if (buf[i] !== 0) return;
  }
}

/** The three keccaks of one try, over preallocated buffers (no ABI encoder in the loop). */
class Miner {
  /** abi.encode(creator, salt) */
  private readonly inner = new Uint8Array(64);
  /** abi.encode(launcher, keccak(inner)) */
  private readonly outer = new Uint8Array(64);
  /** 0xff ‖ deployer ‖ scopedSalt ‖ initCodeHash */
  private readonly create2 = new Uint8Array(85);
  private readonly hi: number;
  private readonly lo: number;

  constructor(input: MiningInput, suffix: string) {
    [this.hi, this.lo] = suffixBytes(suffix);
    addressInto(this.inner, 12, input.creator);
    this.inner.set(hexToBytes(input.startSalt, { size: 32 }), 32);
    addressInto(this.outer, 12, input.launcher);
    this.create2[0] = 0xff;
    addressInto(this.create2, 1, input.tokenDeployer);
    this.create2.set(hexToBytes(input.initCodeHash, { size: 32 }), 53);
  }

  /** The address hash of the current salt; the address is its last 20 bytes. */
  private hash(): Uint8Array {
    this.outer.set(keccak256(this.inner, 'bytes'), 32);
    this.create2.set(keccak256(this.outer, 'bytes'), 21);
    return keccak256(this.create2, 'bytes');
  }

  /** True when the current salt's address ends in the suffix. */
  hit(): boolean {
    const h = this.hash();
    return h[30] === this.hi && h[31] === this.lo;
  }

  token(): Address {
    return getAddress(bytesToHex(this.hash().slice(12)));
  }

  salt(): Hex {
    return bytesToHex(this.inner.slice(32));
  }

  next() {
    increment(this.inner, 32);
  }
}

/** The coin address a launch with `salt` creates (what `launcher.predictToken(creator, params)` returns). */
export function predictToken({ launcher, tokenDeployer, creator, initCodeHash }: Omit<MiningInput, 'startSalt'>, salt: Hex): Address {
  // The suffix plays no part in the address itself.
  return new Miner({ launcher, tokenDeployer, creator, initCodeHash, startSalt: salt }, '0000').token();
}

const yieldToLoop = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Counts the salt up from `startSalt` until the coin address ends in `suffix` (four hex digits). Works in slices of
 * about 12 ms and yields to the event loop between them, so a page stays responsive; stops after `maxAttempts` (or when
 * `signal` aborts) with a `SaltMiningError` whose message can be shown as is. `onProgress` gets the tries so far after
 * each slice.
 */
export async function mineSalt(
  input: MiningInput,
  suffix: string,
  opts: { maxAttempts?: number; signal?: AbortSignal; onProgress?: (attempts: number) => void } = {},
): Promise<MinedSalt> {
  const max = opts.maxAttempts ?? MAX_MINING_ATTEMPTS;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const started = now();
  let sliceStart = started;
  const m = new Miner(input, suffix);
  for (let attempts = 1; attempts <= max; attempts++) {
    if (m.hit()) return { salt: m.salt(), token: m.token(), attempts, ms: Math.round(now() - started) };
    m.next();
    if (attempts % CLOCK_EVERY === 0 && now() - sliceStart >= SLICE_MS) {
      opts.onProgress?.(attempts);
      await yieldToLoop();
      if (opts.signal?.aborted) throw new SaltMiningError('Stopped looking for the coin’s address.', attempts);
      sliceStart = now();
    }
  }
  throw new SaltMiningError(
    `No coin address ending in ${suffix} turned up in ${max.toLocaleString('en-US')} tries, which almost never happens. Nothing was sent: try the launch again.`,
    max,
  );
}
