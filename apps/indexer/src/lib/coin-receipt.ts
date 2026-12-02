/**
 * Transaction receipts for the handlers of coins without an agent and of their privacy wrappers (a swap's `Swap` and
 * credits, a launch's logs, the deposit behind a wrap). No `ponder.on` registrations here.
 */
import type { Hex } from 'viem';

import { rpcClient } from './rpc';
import { lc, type Ctx } from './store';
import type { ReceiptLog } from './swaps';

export type Receipt = { blockHash: Hex; logs: readonly ReceiptLog[] };

let last: { key: string; receipt: Receipt } | null = null;

/**
 * A transaction's receipt through Ponder's client, which keeps it in its RPC cache. That cache is keyed by the hash
 * alone, so a receipt stored before a reorg moved the transaction is read again from the indexer's own client. The
 * last one is remembered: a transaction with several swaps asks for the same receipt once per `Trade`.
 */
export async function receiptOf(context: Ctx, at: { txHash: Hex; blockHash: Hex }): Promise<Receipt> {
  const key = `${at.txHash}-${at.blockHash}`;
  if (last?.key === key) return last.receipt;
  let receipt = (await context.client.getTransactionReceipt({ hash: at.txHash })) as unknown as Receipt;
  if (lc(receipt.blockHash) !== lc(at.blockHash)) {
    receipt = (await rpcClient().getTransactionReceipt({ hash: at.txHash })) as unknown as Receipt;
    if (lc(receipt.blockHash) !== lc(at.blockHash)) throw new Error(`[indexer] receipt of ${at.txHash} is in block ${receipt.blockHash}, the event in ${at.blockHash}`);
  }
  last = { key, receipt };
  return receipt;
}

/** Test hook: forget the remembered receipt. */
export function resetReceipts(): void {
  last = null;
}
