/**
 * The only module that holds the admin wallet's key: the guardian owner, which also owns Bootr's launch factory. It
 * signs exactly five kinds of transactions:
 * approveSessionKey, revokeSessionKey/revokeAllSessionKeys(Batch), `EntryPoint.depositTo(kernel)` (a kernel's
 * starting gas, gas.ts), (with ENABLE_MODE_SELF_BUNDLE) `EntryPoint.handleOps` for enable-mode userOps that
 * strict bundlers refuse, and `batchSetQuoteStartTicks` on Bootr's launch factory (the start ticks of its pairs,
 * start-ticks.ts; only on the factory the signer was created with, and nothing else of the factory's owner functions).
 * Swap the implementation for a KMS/hardware signer without touching the rest of the supervisor.
 *
 * Nonces. viem asks the node for the account's pending transaction count each time it sends, and nothing here kept
 * two sends apart: the tick (approve, revoke, self-bundled operations), the admin API (revocations) and the start-tick
 * job each call this module on their own clock, and two sends that asked at the same moment got the same nonce, so
 * one of them was refused or replaced the other. Every method therefore runs in one queue (`serial`): it simulates,
 * sends and waits for its receipt before the next one starts, so the next count already includes it. The queue covers
 * this process only; a transaction the owner sends by hand from the same wallet at the same moment can still take a
 * nonce first, and the send here then fails without effect and is tried again by its caller.
 */
import { createWalletClient, http, type Address, type Chain, type Hex, type PublicClient, type TransactionReceipt, type Transport } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { entryPoint07Abi, entryPoint07Address, type PackedUserOperation } from 'viem/account-abstraction';
import { guardianAbi, launchFactoryAbi } from './abi.js';
import { handleOpsError } from './entrypoint.js';

/** One pair's new start tick, guarded by the revision the caller read (`quoteRevision`): a pair changed since then reverts the batch. */
export interface StartTickUpdate {
  quoteToken: Address;
  newStartTick: number;
  expectedRevision: bigint;
}

/**
 * A transaction of this module that did not go through, with how far it got: `simulation` = refused before anything was
 * sent, `send` = the node did not take it, `receipt` = sent, and it reverted or its receipt did not come (`txHash` set).
 */
export class AdminTxError extends Error {
  readonly stage: 'simulation' | 'send' | 'receipt';
  readonly txHash?: Hex;
  constructor(stage: 'simulation' | 'send' | 'receipt', message: string, options: { cause?: unknown; txHash?: Hex } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AdminTxError';
    this.stage = stage;
    if (options.txHash) this.txHash = options.txHash;
  }
}

export interface AdminSigner {
  readonly address: Address;
  approveSessionKey(kernel: Address, permissionId: Hex, validatorData: Hex): Promise<{ txHash: Hex; digest: Hex; nonce: number }>;
  revokeSessionKey(kernel: Address, permissionId: Hex, deinitData: Hex): Promise<{ txHash: Hex }>;
  revokeAllSessionKeys(kernel: Address): Promise<{ txHash: Hex }>;
  /** `guardian.revokeAllSessionKeysBatch(kernels)`: one transaction bumping every kernel's valid nonce (panic path). */
  revokeAllSessionKeysBatch(kernels: readonly Address[]): Promise<{ txHash: Hex }>;
  /**
   * Self-bundles packed userOps: `EntryPoint.handleOps(ops, beneficiary)` sent from the admin EOA. The call is
   * simulated first and a `FailedOp` / `FailedOpWithRevert` reason is surfaced in the error; resolves once the
   * transaction is mined (the receipt carries the `UserOperationEvent` logs).
   */
  handleOps(ops: readonly PackedUserOperation[], beneficiary: Address): Promise<{ txHash: Hex; receipt: TransactionReceipt }>;
  /**
   * `batchSetQuoteStartTicks(updates)` on Bootr's launch factory: one transaction, simulated first, resolved once it is
   * mined. The factory wants 1 to 64 updates sorted by token address; the caller builds them that way (start-ticks.ts).
   * Throws `AdminTxError` with the stage that failed.
   */
  setQuoteStartTicks(updates: readonly StartTickUpdate[]): Promise<{ txHash: Hex }>;
}

export function createLocalAdminSigner(args: {
  privateKey: Hex;
  chain: Chain;
  rpcUrl: string;
  guardian: Address;
  publicClient: PublicClient<Transport, Chain>;
  entryPoint?: Address;
  /** Bootr's launch factory (`BOOTR_LAUNCH_FACTORY_ADDRESS`): the only contract `setQuoteStartTicks` sends to. Unset = that method refuses. */
  launchFactory?: Address;
  /** Max ETH (wei) deposited into the EntryPoint for a sender before a self-bundled op. Default 0.005 ETH. */
  maxPrefundWei?: bigint;
}): AdminSigner {
  const account = privateKeyToAccount(args.privateKey);
  const wallet = createWalletClient({ account, chain: args.chain, transport: http(args.rpcUrl) });
  const { publicClient, guardian, chain } = args;
  const entryPoint = args.entryPoint ?? entryPoint07Address;
  const maxPrefundWei = args.maxPrefundWei ?? 5_000_000_000_000_000n;
  const launchFactory = args.launchFactory;
  // One transaction of this key at a time (see "Nonces" above). A failed one does not hold the next back.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(send: () => Promise<T>): Promise<T> => {
    const run = tail.then(send, send);
    tail = run.catch(() => undefined);
    return run;
  };
  const signer: AdminSigner = {
    address: account.address,
    async approveSessionKey(kernel, permissionId, validatorData) {
      const { request, result } = await publicClient.simulateContract({
        account,
        address: guardian,
        abi: guardianAbi,
        functionName: 'approveSessionKey',
        args: [kernel, permissionId, validatorData],
      });
      const txHash = await wallet.writeContract(request);
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      return { txHash, digest: result[0], nonce: result[1] };
    },
    async revokeSessionKey(kernel, permissionId, deinitData) {
      const { request } = await publicClient.simulateContract({ account, address: guardian, abi: guardianAbi, functionName: 'revokeSessionKey', args: [kernel, permissionId, deinitData] });
      const txHash = await wallet.writeContract(request);
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      return { txHash };
    },
    async revokeAllSessionKeys(kernel) {
      const { request } = await publicClient.simulateContract({ account, address: guardian, abi: guardianAbi, functionName: 'revokeAllSessionKeys', args: [kernel] });
      const txHash = await wallet.writeContract(request);
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      return { txHash };
    },
    async revokeAllSessionKeysBatch(kernels) {
      const { request } = await publicClient.simulateContract({ account, address: guardian, abi: guardianAbi, functionName: 'revokeAllSessionKeysBatch', args: [[...kernels]] });
      const txHash = await wallet.writeContract(request);
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      return { txHash };
    },
    async setQuoteStartTicks(updates) {
      if (!launchFactory) throw new AdminTxError('simulation', 'the admin signer was created without a launch factory (BOOTR_LAUNCH_FACTORY_ADDRESS)');
      let request: Parameters<typeof wallet.writeContract>[0];
      try {
        ({ request } = await publicClient.simulateContract({
          account,
          address: launchFactory,
          abi: launchFactoryAbi,
          functionName: 'batchSetQuoteStartTicks',
          args: [updates.map((u) => ({ quoteToken: u.quoteToken, newStartTickToken0Frame: u.newStartTick, expectedRevision: u.expectedRevision }))],
        }));
      } catch (err) {
        throw new AdminTxError('simulation', `batchSetQuoteStartTicks was refused in simulation: ${shortMessage(err)}`, { cause: err });
      }
      let txHash: Hex;
      try {
        txHash = await wallet.writeContract(request);
      } catch (err) {
        throw new AdminTxError('send', `batchSetQuoteStartTicks could not be sent: ${shortMessage(err)}`, { cause: err });
      }
      let receipt: TransactionReceipt;
      try {
        receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
      } catch (err) {
        throw new AdminTxError('receipt', `no receipt for batchSetQuoteStartTicks transaction ${txHash}: ${shortMessage(err)}`, { cause: err, txHash });
      }
      if (receipt.status !== 'success') throw new AdminTxError('receipt', `batchSetQuoteStartTicks transaction ${txHash} reverted on-chain`, { txHash });
      return { txHash };
    },
    async handleOps(ops, beneficiary) {
      // Self-bundled ops have no paymaster: the sender pays its prefund from its EntryPoint deposit or ETH
      // balance. Fresh kernels hold neither, so top up the deposit (bounded by maxPrefundWei) before sending.
      for (const op of ops) {
        const verification = BigInt(`0x${op.accountGasLimits.slice(2, 34)}`);
        const call = BigInt(`0x${op.accountGasLimits.slice(34, 66)}`);
        const maxFee = BigInt(`0x${op.gasFees.slice(34, 66)}`);
        const required = (verification + call + op.preVerificationGas) * maxFee;
        const [deposit, balance] = await Promise.all([
          publicClient.readContract({ address: entryPoint, abi: entryPoint07Abi, functionName: 'balanceOf', args: [op.sender] }),
          publicClient.getBalance({ address: op.sender }),
        ]);
        const shortfall = required - deposit - balance;
        if (shortfall <= 0n) continue;
        const topUp = (shortfall * 11n) / 10n;
        if (topUp > maxPrefundWei) throw new Error(`self-bundle prefund ${topUp} wei for ${op.sender} exceeds ENABLE_MODE_MAX_PREFUND_WEI (${maxPrefundWei})`);
        const depositHash = await wallet.writeContract({ account, address: entryPoint, abi: entryPoint07Abi, functionName: 'depositTo', args: [op.sender], value: topUp, chain });
        await publicClient.waitForTransactionReceipt({ hash: depositHash });
      }
      let request: Parameters<typeof wallet.writeContract>[0];
      try {
        ({ request } = await publicClient.simulateContract({
          account,
          address: entryPoint,
          abi: entryPoint07Abi,
          functionName: 'handleOps',
          args: [ops as PackedUserOperation[], beneficiary],
        }));
      } catch (err) {
        throw handleOpsError(err);
      }
      const txHash = await wallet.writeContract(request);
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
      if (receipt.status !== 'success') throw new Error(`EntryPoint.handleOps transaction ${txHash} reverted on-chain`);
      return { txHash, receipt };
    },
  };
  return {
    address: signer.address,
    approveSessionKey: (...a) => serial(() => signer.approveSessionKey(...a)),
    revokeSessionKey: (...a) => serial(() => signer.revokeSessionKey(...a)),
    revokeAllSessionKeys: (...a) => serial(() => signer.revokeAllSessionKeys(...a)),
    revokeAllSessionKeysBatch: (...a) => serial(() => signer.revokeAllSessionKeysBatch(...a)),
    handleOps: (...a) => serial(() => signer.handleOps(...a)),
    setQuoteStartTicks: (...a) => serial(() => signer.setQuoteStartTicks(...a)),
  };
}

/** viem's one-line reason when the error has one, otherwise the first line of its message. */
function shortMessage(err: unknown): string {
  const short = (err as { shortMessage?: unknown } | null)?.shortMessage;
  if (typeof short === 'string' && short) return short;
  return (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 300);
}
