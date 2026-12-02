/**
 * The local admin signer (admin-signer.ts): the start-tick transaction it signs for Bootr's launch factory, and the one
 * queue every transaction of the admin wallet goes through, so that two callers on different clocks (the tick, the
 * admin API, the start-tick job) can never be given the same nonce.
 *
 * The signer sends through its own wallet client over HTTP, so the node here is a small JSON-RPC server on localhost
 * that counts the nonce it hands out the way a real node does: the pending count grows when a transaction is taken.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeFunctionData, getAddress, keccak256, parseTransaction, type Address, type Chain, type Hex, type PublicClient, type Transport } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { afterEach, describe, expect, it } from 'vitest';
import { guardianAbi, launchFactoryAbi } from '../src/abi.js';
import { AdminTxError, createLocalAdminSigner, type StartTickUpdate } from '../src/admin-signer.js';
import { ADMIN_PK, GUARDIAN, KERNEL } from './helpers.js';

const FACTORY: Address = getAddress('0xfac7000000000000000000000000000000000001');
const ADMIN = privateKeyToAccount(ADMIN_PK).address;
const UPDATES: StartTickUpdate[] = [
  { quoteToken: getAddress('0x0000000000000000000000000000000000000000'), newStartTick: -200_200, expectedRevision: 4n },
  { quoteToken: getAddress('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'), newStartTick: 276_400, expectedRevision: 1n },
];
const FIRST_NONCE = 41;

interface Node {
  url: string;
  /** Transactions the node took, in order. */
  taken: { nonce: number; to: Address | null; data: Hex; hash: Hex }[];
  /** How often the pending transaction count was asked for. */
  nonceReads: () => number;
  close: () => Promise<void>;
}

/** A node that answers what a wallet asks before it sends, and counts the account's pending nonce. */
async function node(): Promise<Node> {
  let pending = FIRST_NONCE;
  let nonceReads = 0;
  const taken: Node['taken'] = [];
  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'eth_chainId':
        return `0x${baseSepolia.id.toString(16)}`;
      case 'eth_getTransactionCount':
        nonceReads += 1;
        return `0x${pending.toString(16)}`;
      case 'eth_estimateGas':
        return '0x30d40';
      case 'eth_maxPriorityFeePerGas':
        return '0x1';
      case 'eth_gasPrice':
        return '0x5';
      case 'eth_getBlockByNumber':
        return { number: '0x10', hash: `0x${'11'.repeat(32)}`, parentHash: `0x${'22'.repeat(32)}`, timestamp: '0x6900000', baseFeePerGas: '0x3', gasLimit: '0x2625a00', gasUsed: '0x0', transactions: [], uncles: [], difficulty: '0x0', size: '0x1', nonce: '0x0000000000000000', logsBloom: `0x${'00'.repeat(256)}`, miner: GUARDIAN, extraData: '0x', sha3Uncles: `0x${'33'.repeat(32)}`, stateRoot: `0x${'44'.repeat(32)}`, transactionsRoot: `0x${'55'.repeat(32)}`, receiptsRoot: `0x${'66'.repeat(32)}`, mixHash: `0x${'77'.repeat(32)}`, totalDifficulty: '0x0' };
      case 'eth_sendRawTransaction': {
        const raw = (params as [Hex])[0];
        const tx = parseTransaction(raw);
        if (tx.nonce !== pending) throw new Error(`nonce too low: the node expected ${pending}, the transaction carries ${tx.nonce}`);
        pending += 1;
        const hash = keccak256(raw);
        taken.push({ nonce: tx.nonce, to: tx.to ? getAddress(tx.to) : null, data: tx.data ?? '0x', hash });
        return hash;
      }
      default:
        throw new Error(`unmocked ${method}`);
    }
  };
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const one = (call: { id: number; method: string; params?: unknown[] }) => {
        try {
          return { jsonrpc: '2.0', id: call.id, result: answer(call.method, call.params ?? []) };
        } catch (err) {
          return { jsonrpc: '2.0', id: call.id, error: { code: -32000, message: (err as Error).message } };
        }
      };
      const parsed = JSON.parse(body) as { id: number; method: string; params?: unknown[] } | { id: number; method: string; params?: unknown[] }[];
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, taken, nonceReads: () => nonceReads, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** The reading side: simulations pass (or fail as told), and each receipt comes only when the test lets it. */
function reader(opts: { simulationFails?: (functionName: string) => Error | null; receiptStatus?: 'success' | 'reverted' } = {}) {
  const simulated: { address: Address; functionName: string; args: unknown[]; account: { address: Address } }[] = [];
  const waiting = new Map<Hex, () => void>();
  const publicClient = {
    async simulateContract(args: { address: Address; functionName: string; args: unknown[]; account: { address: Address } }) {
      simulated.push(args);
      const err = opts.simulationFails?.(args.functionName);
      if (err) throw err;
      return { request: args, result: [`0x${'00'.repeat(32)}`, 0] };
    },
    waitForTransactionReceipt({ hash }: { hash: Hex }) {
      return new Promise((resolve) => waiting.set(hash, () => resolve({ status: opts.receiptStatus ?? 'success', transactionHash: hash, logs: [] })));
    },
  } as unknown as PublicClient<Transport, Chain>;
  return { publicClient, simulated, mine: (hash: Hex) => waiting.get(hash)?.(), waitingFor: () => [...waiting.keys()] };
}

let open: Node | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

/** `launchFactory: null` = a signer created without one. */
const signerOn = (n: Pick<Node, 'url'>, publicClient: PublicClient<Transport, Chain>, launchFactory: Address | null = FACTORY) =>
  createLocalAdminSigner({ privateKey: ADMIN_PK, chain: baseSepolia, rpcUrl: n.url, guardian: GUARDIAN, publicClient, ...(launchFactory ? { launchFactory } : {}) });

describe('setQuoteStartTicks', () => {
  it('simulates batchSetQuoteStartTicks on the launch factory from the admin wallet, sends exactly that, and waits for the receipt', async () => {
    open = await node();
    const r = reader();
    const signer = signerOn(open, r.publicClient);
    const sent = signer.setQuoteStartTicks(UPDATES);
    await expect.poll(() => open!.taken.length).toBe(1);
    let settled = false;
    void sent.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false); // not before it is mined

    r.mine(open.taken[0]!.hash);
    expect(await sent).toEqual({ txHash: open.taken[0]!.hash });
    expect(r.simulated).toHaveLength(1);
    expect(r.simulated[0]).toMatchObject({ address: FACTORY, functionName: 'batchSetQuoteStartTicks', account: { address: ADMIN } });
    expect(open.taken[0]).toMatchObject({ to: FACTORY, nonce: FIRST_NONCE });
    const call = decodeFunctionData({ abi: launchFactoryAbi, data: open.taken[0]!.data });
    expect(call.functionName).toBe('batchSetQuoteStartTicks');
    expect(call.args).toEqual([UPDATES.map((u) => ({ quoteToken: u.quoteToken, newStartTickToken0Frame: u.newStartTick, expectedRevision: u.expectedRevision }))]);
  });

  it('a batch the factory would revert is refused in simulation: nothing is signed or sent', async () => {
    open = await node();
    const r = reader({ simulationFails: () => Object.assign(new Error('long text'), { shortMessage: 'The contract function "batchSetQuoteStartTicks" reverted: StaleQuoteRevision' }) });
    const err = await signerOn(open, r.publicClient).setQuoteStartTicks(UPDATES).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdminTxError);
    expect(err).toMatchObject({ stage: 'simulation', message: 'batchSetQuoteStartTicks was refused in simulation: The contract function "batchSetQuoteStartTicks" reverted: StaleQuoteRevision' });
    expect(open.taken).toEqual([]);
    expect(open.nonceReads()).toBe(0);
  });

  it('a transaction that reverts on chain is reported with its hash, and one the node refuses as not sent', async () => {
    open = await node();
    const r = reader({ receiptStatus: 'reverted' });
    const signer = signerOn(open, r.publicClient);
    const sent = signer.setQuoteStartTicks(UPDATES).catch((e: unknown) => e);
    await expect.poll(() => open!.taken.length).toBe(1);
    r.mine(open.taken[0]!.hash);
    expect(await sent).toMatchObject({ name: 'AdminTxError', stage: 'receipt', txHash: open.taken[0]!.hash });

    const down = signerOn({ url: 'http://127.0.0.1:9' }, reader().publicClient);
    expect(await down.setQuoteStartTicks(UPDATES).catch((e: unknown) => e)).toMatchObject({ name: 'AdminTxError', stage: 'send' });
  }, 30_000);

  it('signs for the factory it was created with only: without one it refuses before anything is simulated', async () => {
    open = await node();
    const r = reader();
    const err = await signerOn(open, r.publicClient, null).setQuoteStartTicks(UPDATES).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'AdminTxError', stage: 'simulation' });
    expect(r.simulated).toEqual([]);
    expect(open.taken).toEqual([]);
  });
});

describe('one transaction of the admin wallet at a time', () => {
  it('two callers at the same moment get consecutive nonces: the second asks for its nonce only after the first is mined', async () => {
    open = await node();
    const r = reader();
    const signer = signerOn(open, r.publicClient);
    // the start-tick job and a revocation from the admin API, at once
    const ticks = signer.setQuoteStartTicks(UPDATES);
    const revoke = signer.revokeAllSessionKeys(KERNEL);

    await expect.poll(() => open!.taken.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // the first is sent and not yet mined: the second has neither been simulated nor asked the node for a nonce
    expect(open.taken).toHaveLength(1);
    expect(open.nonceReads()).toBe(1);
    expect(r.simulated.map((s) => s.functionName)).toEqual(['batchSetQuoteStartTicks']);

    r.mine(open.taken[0]!.hash);
    await ticks;
    await expect.poll(() => open!.taken.length).toBe(2);
    r.mine(open.taken[1]!.hash);
    await revoke;

    expect(open.taken.map((t) => t.nonce)).toEqual([FIRST_NONCE, FIRST_NONCE + 1]);
    expect(open.taken.map((t) => t.to)).toEqual([FACTORY, GUARDIAN]);
    expect(decodeFunctionData({ abi: guardianAbi, data: open.taken[1]!.data }).functionName).toBe('revokeAllSessionKeys');
  });

  it('a transaction that fails does not hold the next one back', async () => {
    open = await node();
    let first = true;
    const r = reader({ simulationFails: () => (first ? ((first = false), new Error('reverted')) : null) });
    const signer = signerOn(open, r.publicClient);
    const refused = signer.setQuoteStartTicks(UPDATES).catch((e: unknown) => e);
    const next = signer.revokeAllSessionKeysBatch([KERNEL]);
    expect(await refused).toMatchObject({ stage: 'simulation' });
    await expect.poll(() => open!.taken.length).toBe(1);
    r.mine(open.taken[0]!.hash);
    expect(await next).toEqual({ txHash: open.taken[0]!.hash });
    expect(open.taken[0]).toMatchObject({ nonce: FIRST_NONCE, to: GUARDIAN });
  });
});
