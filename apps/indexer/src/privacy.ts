import { and, eq } from 'ponder';
import { ponder } from 'ponder:registry';
import * as schema from 'ponder:schema';
import type { Address, Hex } from 'viem';

import { PrivacyWrapperAbi } from '../abis/PrivacyWrapper';
import { safeMessage } from '../rpc-budget';
import { decodePrivacyEnabled } from './lib/coin-launch';
import { receiptOf } from './lib/coin-receipt';
import { bumpCoinStats } from './lib/coin-store';
import { enabledSources } from './lib/env';
import { decodeWrapperEvent, wrapDeposit } from './lib/privacy';
import { lc, type Ctx } from './lib/store';

/**
 * Privacy of coins without an agent (docs/design/private-launches.md sections 3.1 and 4):
 *   BootrCoinLauncher.PrivacyEnabled      the launcher recorded a coin's private version (in the launch transaction,
 *                                         or later from `enablePrivacy`; once per coin, never off again) -> the
 *                                         coin's privacy columns and `privacyWrapper`
 *   PrivacyWrapper.ConfidentialTransfer   a wrap (a mint; its amount is the coin's transfer into the vault in the same
 *                                         receipt) or a private send (sender and receiver, no amount)
 *   PrivacyWrapper.Unwrapped              an unwrap, amount in the clear
 *   PrivacyWrapper.AmountDisclosed        an encrypted amount someone chose to make public
 * A wrapper is followed from the block its `PrivacyEnabled` is in (Ponder's factory on that event). Only what the logs
 * say is written: a private send has no amount here, and none is derived.
 */

type Meta = { txHash: Hex; logIndex: number; blockNumber: bigint; timestamp: number; txFrom: Address };

const metaOf = (event: { transaction: { hash: Hex; from: Address }; log: { logIndex: number }; block: { number: bigint; timestamp: bigint } }): Meta => ({
  txHash: event.transaction.hash,
  logIndex: event.log.logIndex,
  blockNumber: event.block.number,
  timestamp: Number(event.block.timestamp),
  txFrom: lc(event.transaction.from),
});

type AccountDelta = { wrappedIn?: bigint; unwrappedOut?: bigint; wraps?: number; unwraps?: number; transfersOut?: number; transfersIn?: number };

/** An account's public record with one coin's private version (`privacyAccount`). */
async function bumpAccount(context: Ctx, coin: Hex, account: Address, ts: number, d: AccountDelta) {
  await context.db
    .insert(schema.privacyAccount)
    .values({
      id: `${coin}-${account}`,
      coin,
      account,
      wrappedIn: d.wrappedIn ?? 0n,
      unwrappedOut: d.unwrappedOut ?? 0n,
      wraps: d.wraps ?? 0,
      unwraps: d.unwraps ?? 0,
      transfersOut: d.transfersOut ?? 0,
      transfersIn: d.transfersIn ?? 0,
      firstAt: ts,
      lastAt: ts,
    })
    .onConflictDoUpdate((r) => ({
      wrappedIn: r.wrappedIn + (d.wrappedIn ?? 0n),
      unwrappedOut: r.unwrappedOut + (d.unwrappedOut ?? 0n),
      wraps: r.wraps + (d.wraps ?? 0),
      unwraps: r.unwraps + (d.unwraps ?? 0),
      transfersOut: r.transfersOut + (d.transfersOut ?? 0),
      transfersIn: r.transfersIn + (d.transfersIn ?? 0),
      lastAt: Math.max(r.lastAt, ts),
    }));
}

async function insertActivity(
  context: Ctx,
  w: { id: Hex; coin: Hex },
  a: { kind: 'wrap' | 'unwrap' | 'transfer'; account: Address; counterparty: Address; amount: bigint | null; handle: Hex | null },
  m: Meta,
): Promise<boolean> {
  const row = await context.db
    .insert(schema.privacyActivity)
    .values({ id: `${m.txHash}-${m.logIndex}`, coin: w.coin, wrapper: w.id, ...a, disclosed: null, txFrom: m.txFrom, timestamp: m.timestamp, blockNumber: m.blockNumber, logIndex: m.logIndex, txHash: m.txHash })
    .onConflictDoNothing();
  return !!row;
}

if (enabledSources().BootrCoinLauncher) {
  ponder.on('BootrCoinLauncher:PrivacyEnabled', async ({ event, context }) => {
    const a = decodePrivacyEnabled(event.args as unknown as Record<string, unknown>);
    const c = await context.db.find(schema.coin, { id: a.token });
    // Only coins the indexer holds, and only once: the launcher records one wrapper per coin, for good.
    if (!c || c.privacy) return;
    const ts = Number(event.block.timestamp);
    // The vault that holds the wrapped coins (Inco's shared one), as the wrapper names it.
    let vault: Address | null = null;
    try {
      vault = lc(await context.client.readContract({ abi: PrivacyWrapperAbi, address: a.wrapper, functionName: 'commonVault' }));
    } catch (err) {
      console.warn(`[indexer] commonVault() of wrapper ${a.wrapper} failed, wraps of ${a.token} are matched without it: ${safeMessage(err)}`);
    }
    const atLaunch = c.launchTx === event.transaction.hash;
    await context.db
      .insert(schema.privacyWrapper)
      .values({ id: a.wrapper, coin: a.token, vault, wrapperFactory: a.wrapperFactory, created: a.created, atLaunch, enabledAt: ts, blockNumber: event.block.number, txHash: event.transaction.hash })
      .onConflictDoNothing();
    await context.db.update(schema.coin, { id: a.token }).set({ privacy: true, privacyWrapper: a.wrapper, privacyVault: vault, privacyEnabledAt: ts, privacyAtLaunch: atLaunch, privacyTx: event.transaction.hash });
    await bumpCoinStats(context, ts, { privacyCoins: 1 });
  });
}

if (enabledSources().PrivacyWrapper) {
  ponder.on('PrivacyWrapper:ConfidentialTransfer', async ({ event, context }) => {
    const w = await context.db.find(schema.privacyWrapper, { id: lc(event.log.address) });
    if (!w) return;
    const e = decodeWrapperEvent('ConfidentialTransfer', event.args as unknown as Record<string, unknown>);
    if (e?.eventName !== 'ConfidentialTransfer') return;
    const m = metaOf(event);
    if (e.move === 'burn') return; // an unwrap's burn: `Unwrapped` follows with the amount and the recipient
    if (e.move === 'transfer') {
      // A private send: the two addresses are public, the amount is not, and none is recorded.
      if (!(await insertActivity(context, w, { kind: 'transfer', account: e.from, counterparty: e.to, amount: null, handle: e.handle }, m))) return;
      await context.db.update(schema.coin, { id: w.coin }).set((r) => ({ privateTransfers: r.privateTransfers + 1 }));
      await bumpAccount(context, w.coin, e.from, m.timestamp, { transfersOut: 1 });
      await bumpAccount(context, w.coin, e.to, m.timestamp, { transfersIn: 1 });
      return;
    }
    // A wrap: the amount is the coin's transfer into the vault, just before this mint in the same receipt.
    const receipt = await receiptOf(context, { txHash: m.txHash, blockHash: event.block.hash });
    const deposit = wrapDeposit(receipt.logs, { coin: w.coin, vault: w.vault, mintLogIndex: m.logIndex });
    if (!deposit) console.warn(`[indexer] wrap of ${w.coin} at log ${m.logIndex} of ${m.txHash}: no transfer of the coin into the vault before it; recorded without an amount`);
    const amount = deposit?.amount ?? null;
    // Without the deposit the payer is not known either: the row keeps the mint's own zero address.
    if (!(await insertActivity(context, w, { kind: 'wrap', account: e.to, counterparty: deposit?.payer ?? e.from, amount, handle: e.handle }, m))) return;
    await context.db.update(schema.coin, { id: w.coin }).set((r) => ({ wrappedTotal: r.wrappedTotal + (amount ?? 0n), wraps: r.wraps + 1 }));
    await bumpAccount(context, w.coin, e.to, m.timestamp, { wrappedIn: amount ?? 0n, wraps: 1 });
    await bumpCoinStats(context, m.timestamp, { wraps: 1 });
  });

  ponder.on('PrivacyWrapper:Unwrapped', async ({ event, context }) => {
    const w = await context.db.find(schema.privacyWrapper, { id: lc(event.log.address) });
    if (!w) return;
    const e = decodeWrapperEvent('Unwrapped', event.args as unknown as Record<string, unknown>);
    if (e?.eventName !== 'Unwrapped') return;
    const m = metaOf(event);
    if (!(await insertActivity(context, w, { kind: 'unwrap', account: e.from, counterparty: e.to, amount: e.amount, handle: null }, m))) return;
    // Never below zero: a wrapper someone created before the launcher recorded it may hold wraps the indexer did not see.
    await context.db.update(schema.coin, { id: w.coin }).set((r) => ({ wrappedTotal: r.wrappedTotal > e.amount ? r.wrappedTotal - e.amount : 0n, unwraps: r.unwraps + 1 }));
    await bumpAccount(context, w.coin, e.from, m.timestamp, { unwrappedOut: e.amount, unwraps: 1 });
    await bumpCoinStats(context, m.timestamp, { unwraps: 1 });
  });

  /** Someone with access made one encrypted amount public: the rows that carry that reference now have its value. */
  ponder.on('PrivacyWrapper:AmountDisclosed', async ({ event, context }) => {
    const wrapper = lc(event.log.address);
    if (!(await context.db.find(schema.privacyWrapper, { id: wrapper }))) return;
    const e = decodeWrapperEvent('AmountDisclosed', event.args as unknown as Record<string, unknown>);
    if (e?.eventName !== 'AmountDisclosed') return;
    const rows = await context.db.sql
      .select()
      .from(schema.privacyActivity)
      .where(and(eq(schema.privacyActivity.wrapper, wrapper), eq(schema.privacyActivity.handle, e.handle)));
    for (const row of rows) await context.db.update(schema.privacyActivity, { id: row.id }).set({ disclosed: e.amount });
  });
}
