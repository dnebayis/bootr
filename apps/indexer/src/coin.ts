import { ponder } from 'ponder:registry';
import * as schema from 'ponder:schema';
import type { Address, Hex } from 'viem';

import { LaunchHookAbi, LaunchTokenAbi } from '../abis/LaunchSuite';
import { safeMessage } from '../rpc-budget';
import {
  coinEditPatch,
  coinLaunchFacts,
  coinPoolKey,
  coinSplit,
  decodeCoinEdit,
  decodeCoinLaunched,
  decodeLog,
  DEFAULT_LAUNCH_SUPPLY,
  seededTicks,
  type HookSlot,
} from './lib/coin-launch';
import { applyCoinClaim, applyCoinTransfer, applyHookSwap, bumpCoinStats } from './lib/coin-store';
import { hookSwaps, type HookSwap } from './lib/coin-swaps';
import { enabledSources, indexerEnv } from './lib/env';
import { oneSidedLiquidity } from './lib/price';
import { quoteAsset } from './lib/quote';
import { rpcClient } from './lib/rpc';
import { lc, type Ctx } from './lib/store';
import type { ReceiptLog } from './lib/swaps';

/**
 * Coins without an agent (docs/design/private-launches.md step 4), all in the `coin*` tables:
 *   BootrCoinLauncher.CoinLaunched   the coin, its pool and its fee slots, from the launch receipt (`LaunchSettings`,
 *                                    `LaunchContext`, `LaunchFeePaid`, the hook's `FeeSlotCreated`, the factory's
 *                                    `LaunchTaxConfigured` / `Launched`, `Initialize` / `ModifyLiquidity`, the coin's
 *                                    genesis metadata), then the replay of the launch transaction's earlier logs:
 *                                    the coin's transfers and the dev buy
 *   BootrCoinLauncher.Coin*Updated   the creator's image and metadata edits and the lock
 *   BootrCoinLauncher (owner)        `CoinDefaultsUpdated`, `LaunchFeeUpdated`, `WrapperFactoryUpdated`,
 *                                    `QuoteBlockedUpdated`
 *   BootrCoin.Transfer               balances, holders, the dead balance
 *   LaunchHook.Trade                 one swap of a coin's pool, whole: the trade and every credit of its tax, from that
 *                                    transaction's receipt (lib/coin-swaps.ts)
 *   LaunchHook.FeeSlot*Updated       a slot admin moved a slot's recipient or admin
 *   LaunchFeeEscrow.Claimed          a recipient's whole balance of one asset paid out
 * The privacy wrappers are in src/privacy.ts. Events of pools that no followed launcher launched are dropped.
 */

type Receipt = { blockHash: Hex; logs: readonly ReceiptLog[] };
let lastReceipt: { key: string; receipt: Receipt } | null = null;

/**
 * A transaction's receipt through Ponder's client, which keeps it in its RPC cache. That cache is keyed by the hash
 * alone, so a receipt stored before a reorg moved the transaction is read again from the indexer's own client. The
 * last one is remembered: a transaction with several swaps asks for the same receipt once per `Trade`.
 */
async function receiptOf(context: Ctx, at: { txHash: Hex; blockHash: Hex }): Promise<Receipt> {
  const key = `${at.txHash}-${at.blockHash}`;
  if (lastReceipt?.key === key) return lastReceipt.receipt;
  let receipt = (await context.client.getTransactionReceipt({ hash: at.txHash })) as unknown as Receipt;
  if (lc(receipt.blockHash) !== lc(at.blockHash)) {
    receipt = (await rpcClient().getTransactionReceipt({ hash: at.txHash })) as unknown as Receipt;
    if (lc(receipt.blockHash) !== lc(at.blockHash)) throw new Error(`[indexer] receipt of ${at.txHash} is in block ${receipt.blockHash}, the event in ${at.blockHash}`);
  }
  lastReceipt = { key, receipt };
  return receipt;
}

/** Test hook: forget the remembered receipt. */
export function resetCoinReceipts(): void {
  lastReceipt = null;
}

/** A printable symbol of at most 32 characters from a token's own `symbol()`. */
function cleanSymbol(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 32) : '';
}

if (enabledSources().BootrCoinLauncher) {
  ponder.on('BootrCoinLauncher:CoinLaunched', async ({ event, context }) => {
    const env = indexerEnv();
    const suite = env.launchSuite!;
    const a = decodeCoinLaunched(event.args as unknown as Record<string, unknown>);
    const token = a.token;
    const launcher = lc(event.log.address);
    const poolManager = env.addresses.uniswap.poolManager;
    const ts = Number(event.block.timestamp);

    const receipt = await receiptOf(context, { txHash: event.transaction.hash, blockHash: event.block.hash });
    const facts = coinLaunchFacts(receipt.logs, { token, launcher, poolManager, factory: suite.factory });
    const s = facts.settings;
    if (!s) {
      console.warn(`[indexer] CoinLaunched ${token} (${event.transaction.hash}): no LaunchSettings in the receipt; skipping`);
      return;
    }
    // Every swap and credit of a coin is learned from the followed hook, and every payout from the followed escrow.
    if (s.hook !== lc(suite.hook)) {
      console.warn(`[indexer] CoinLaunched ${token}: launched on hook ${s.hook}, the indexer follows ${suite.hook} (BOOTR_LAUNCH_HOOK_ADDRESS); skipping`);
      return;
    }
    if (s.feeEscrow !== lc(suite.feeEscrow)) {
      console.warn(`[indexer] coin ${token} pays through escrow ${s.feeEscrow}, the indexer follows ${suite.feeEscrow} (BOOTR_LAUNCH_FEE_ESCROW_ADDRESS): its claims will be missing`);
    }

    // Slots: FeeSlotCreated (same receipt), else the hook's own view.
    let slots: HookSlot[] = facts.slots;
    if (slots.length === 0) {
      try {
        const r = await context.client.readContract({ abi: LaunchHookAbi, address: s.hook, functionName: 'poolFeeSlots', args: [s.poolId] });
        slots = r.map((x, slot) => ({ slot, recipient: lc(x.recipient), admin: lc(x.admin), weightBps: Number(x.weightBps) }));
      } catch (err) {
        console.warn(`[indexer] poolFeeSlots(${s.poolId}) failed, coin ${token} has no fee slots yet: ${safeMessage(err)}`);
      }
    }
    const split = coinSplit(slots, { launcher, buyTaxBps: s.buyTaxBps, burnShareBps: s.burnBps, dividendShareBps: s.dividendBps, policy: facts.policy });
    split.slots.forEach((x) => {
      if (!x.kind) console.warn(`[indexer] coin ${token}: slot ${x.slot} (${x.recipient}, admin ${x.admin}) has no known kind`);
    });

    const key = coinPoolKey(token, s.quoteToken, s.hook, s.tickSpacing);
    const coinIsToken0 = key.currency0 === token;
    const pairedToken = coinIsToken0 ? key.currency1 : key.currency0;
    const read = <T>(address: Address, fn: 'name' | 'symbol' | 'decimals' | 'totalSupply', fallback: T) =>
      context.client.readContract({ abi: LaunchTokenAbi, address, functionName: fn }).catch(() => fallback) as Promise<T>;
    // ETH and USDC are known by address and have a USD price; any other registered asset is named by its own views.
    const known = quoteAsset(pairedToken, env.addresses);
    const pairedPriced = known.symbol !== '?';
    const pairedSymbol = pairedPriced ? known.symbol : cleanSymbol(await read<unknown>(pairedToken, 'symbol', '')) || '?';
    const rawDecimals = pairedPriced ? known.decimals : Number(await read<unknown>(pairedToken, 'decimals', 18));
    const pairedDecimals = Number.isInteger(rawDecimals) && rawDecimals >= 0 && rawDecimals <= 36 ? rawDecimals : 18;

    const startingTick = facts.startingTick ?? 0;
    if (facts.startingTick === null) console.warn(`[indexer] coin ${token}: no Initialize of pool ${s.poolId} in the launch receipt; its price is unknown until the first trade`);
    const { tickLower, tickUpper } = facts.position ?? seededTicks(startingTick, coinIsToken0, s.tickSpacing);
    const totalSupply = facts.launchSupply ?? (await read<bigint>(token, 'totalSupply', DEFAULT_LAUNCH_SUPPLY));
    const name = await read(token, 'name', '');
    const symbol = await read(token, 'symbol', '');
    const positionLiquidity = facts.position?.liquidity || oneSidedLiquidity(totalSupply, tickLower, tickUpper, coinIsToken0);
    const launchFeeWei = facts.launchFee?.amount ?? 0n;

    await context.db.insert(schema.coin).values({
      id: token,
      chainId: context.chain.id,
      launcher,
      name,
      symbol,
      image: facts.extraMetadata.image ?? '',
      metadata: facts.extraMetadata.metadata ?? '',
      context: facts.context ?? '',
      creator: a.creator,
      poolId: s.poolId,
      hook: s.hook,
      feeEscrow: s.feeEscrow,
      pairedToken,
      pairedSymbol,
      pairedDecimals,
      pairedPriced,
      coinIsToken0,
      tickSpacing: s.tickSpacing,
      startingTick,
      tickLower,
      tickUpper,
      buyTaxBps: s.buyTaxBps,
      sellTaxBps: s.sellTaxBps,
      burnShareBps: s.burnBps,
      dividendShareBps: s.dividendBps,
      platformShareBps: a.platformShareBps,
      protocolBps: split.protocolBps,
      platformBps: split.platformBps,
      creatorBps: split.creatorBps,
      rewardsBps: split.rewardsBps,
      burnBps: split.burnBps,
      dividendBps: split.dividendBps,
      protocolRecipient: facts.policy?.recipient ?? null,
      platformRecipient: a.platformRecipient,
      minDividendHolding: s.dividendBps > 0 ? facts.minDividendHolding : null,
      dividendContract: facts.dividendContract,
      antiSnipe: s.antiSnipe,
      metadataEditable: s.metadataEditable,
      metadataLocked: false,
      metadataUpdatedAt: null,
      launchFeeWei,
      launchedAt: ts,
      launchBlock: event.block.number,
      launchTx: event.transaction.hash,
      launchLogIndex: event.log.logIndex,
      totalSupply,
      sqrtPriceX96: BigInt(Math.floor(Math.sqrt(1.0001 ** startingTick) * 2 ** 96)),
      tick: startingTick,
      poolLiquidity: 0n,
      positionLiquidity,
      priceWeth: 0,
      priceQuote: 0,
      priceUsd: 0,
      marketCapUsd: 0,
      liquidityUsd: 0,
      volume24hUsd: 0,
      volume7dUsd: 0,
      fees24hUsd: 0,
      change24hPct: null,
      trades24h: 0,
      tradeCount: 0,
      volumeTotalUsd: 0,
      volumeTotalQuote: 0n,
      feesTotalUsd: 0,
      feesTotalQuote: 0n,
      feesProtocolUsd: 0,
      dividendsTotalUsd: 0,
      dividendsRedirectedUsd: 0,
      burnCreditedTotal: 0n,
      burnedTotal: 0n,
      deadBalance: 0n,
      lastTradeAt: null,
      holders: 0,
      privacy: false,
      privacyWrapper: null,
      privacyVault: null,
      privacyEnabledAt: null,
      privacyAtLaunch: false,
      privacyTx: null,
      wrappedTotal: 0n,
      wraps: 0,
      unwraps: 0,
      privateTransfers: 0,
    });
    await context.db
      .insert(schema.coinPool)
      .values({ id: s.poolId, coin: token, currency0: key.currency0, currency1: key.currency1, fee: key.fee, tickSpacing: key.tickSpacing, hooks: key.hooks })
      .onConflictDoNothing();
    await context.db.insert(schema.coinWindow).values({ id: token, buckets: [] }).onConflictDoNothing();
    for (const x of split.slots) {
      await context.db.insert(schema.coinFeeSlot).values({ id: `${token}-${x.slot}`, coin: token, slot: x.slot, recipient: x.recipient, admin: x.admin, weightBps: x.weightBps, bps: x.bps, kind: x.kind });
    }
    await bumpCoinStats(context, ts, { coins: 1, launchFeesWei: launchFeeWei });

    // The launch transaction's earlier logs precede the coin's rows, so the live handlers passed them over: the coin's
    // transfers (the mint, the seeding, the dev buy's coins on their way to the creator) and the dev buy's swap.
    const before = [...receipt.logs].filter((l) => l.logIndex < event.log.logIndex).sort((x, y) => x.logIndex - y.logIndex);
    const devBuys = new Map<number, HookSwap>(hookSwaps(before, { hook: s.hook, poolManager }).flatMap((g) => (g.poolId === s.poolId ? [[g.tradeLogIndex, g] as const] : [])));
    for (const l of before) {
      const addr = lc(l.address);
      if (addr === token) {
        const ev = decodeLog(LaunchTokenAbi, l);
        if (ev?.eventName === 'Transfer') await applyCoinTransfer(context, token, ev.args.from as Address, ev.args.to as Address, ev.args.value as bigint, ts);
      } else if (addr === s.hook) {
        const g = devBuys.get(l.logIndex);
        const row = g ? await context.db.find(schema.coin, { id: token }) : null;
        if (g && row) await applyHookSwap(context, row, g, { txHash: event.transaction.hash, blockNumber: event.block.number, timestamp: ts, from: event.transaction.from });
      }
    }
  });

  /**
   * The creator's edits through the launcher: the image and the metadata JSON the API serves follow the chain, and
   * `CoinMetadataLocked` ends editing for good. Only coins of ours are touched.
   */
  const onEdit = async (eventName: string, { event, context }: { event: { args: Record<string, unknown>; block: { timestamp: bigint } }; context: Ctx }) => {
    const edit = decodeCoinEdit(eventName, event.args);
    if (!edit) return;
    if (!(await context.db.find(schema.coin, { id: edit.token }))) return;
    await context.db.update(schema.coin, { id: edit.token }).set(coinEditPatch(edit, Number(event.block.timestamp)));
  };
  ponder.on('BootrCoinLauncher:CoinImageUpdated', (x) => onEdit('CoinImageUpdated', x as never));
  ponder.on('BootrCoinLauncher:CoinMetadataUpdated', (x) => onEdit('CoinMetadataUpdated', x as never));
  ponder.on('BootrCoinLauncher:CoinMetadataLocked', (x) => onEdit('CoinMetadataLocked', x as never));

  /** The launcher's own settings, as its events last said (`coinLauncher`). */
  const setLauncher = async (context: Ctx, launcher: string, ts: number, patch: Partial<typeof schema.coinLauncher.$inferInsert>) => {
    const empty = { platformShareBps: null, platformRecipient: null, minTaxBps: null, maxTaxBps: null, maxRewardRows: null, launchFeeWei: null, wrapperFactory: null };
    await context.db
      .insert(schema.coinLauncher)
      .values({ ...empty, ...patch, id: lc(launcher) as Hex, updatedAt: ts })
      .onConflictDoUpdate({ ...patch, updatedAt: ts });
  };
  ponder.on('BootrCoinLauncher:CoinDefaultsUpdated', async ({ event, context }) => {
    const d = event.args.defaults;
    await setLauncher(context, event.log.address, Number(event.block.timestamp), {
      platformShareBps: Number(d.platformShareBps),
      platformRecipient: lc(d.platformRecipient),
      minTaxBps: Number(d.minTaxBps),
      maxTaxBps: Number(d.maxTaxBps),
      maxRewardRows: Number(d.maxRewardRows),
    });
  });
  ponder.on('BootrCoinLauncher:LaunchFeeUpdated', async ({ event, context }) => {
    await setLauncher(context, event.log.address, Number(event.block.timestamp), { launchFeeWei: event.args.launchFeeWei });
  });
  ponder.on('BootrCoinLauncher:WrapperFactoryUpdated', async ({ event, context }) => {
    await setLauncher(context, event.log.address, Number(event.block.timestamp), { wrapperFactory: lc(event.args.wrapperFactory) });
  });

  /** A paired asset the owner took off the launcher, or admitted again. */
  ponder.on('BootrCoinLauncher:QuoteBlockedUpdated', async ({ event, context }) => {
    const launcher = lc(event.log.address);
    const quote = lc(event.args.quote);
    const at = { blocked: event.args.blocked, updatedAt: Number(event.block.timestamp), txHash: event.transaction.hash };
    await context.db
      .insert(schema.coinQuoteBlocked)
      .values({ id: `${launcher}-${quote}`, launcher, quote, ...at })
      .onConflictDoUpdate(at);
  });
}

if (enabledSources().BootrCoin) {
  ponder.on('BootrCoin:Transfer', async ({ event, context }) => {
    const coin = lc(event.log.address);
    const c = await context.db.find(schema.coin, { id: coin });
    // Before its `CoinLaunched` the coin has no row, and the launch handler replays those logs.
    if (!c || (c.launchTx === event.transaction.hash && event.log.logIndex < c.launchLogIndex)) return;
    await applyCoinTransfer(context, coin, event.args.from, event.args.to, event.args.value, Number(event.block.timestamp), true);
  });
}

if (enabledSources().LaunchHook) {
  ponder.on('LaunchHook:Trade', async ({ event, context }) => {
    const p = await context.db.find(schema.coinPool, { id: lc(event.args.poolId) });
    if (!p) return; // a pool no followed launcher launched, or a dev buy ahead of its `CoinLaunched` (replayed there)
    const c = await context.db.find(schema.coin, { id: p.coin });
    if (!c || (c.launchTx === event.transaction.hash && event.log.logIndex < c.launchLogIndex)) return;
    const receipt = await receiptOf(context, { txHash: event.transaction.hash, blockHash: event.block.hash });
    const g = hookSwaps(receipt.logs, { hook: event.log.address, poolManager: indexerEnv().addresses.uniswap.poolManager }).find((x) => x.tradeLogIndex === event.log.logIndex);
    if (!g) {
      console.warn(`[indexer] coin ${c.id}: the Trade at log ${event.log.logIndex} of ${event.transaction.hash} is not in its receipt; skipping it`);
      return;
    }
    await applyHookSwap(context, c, g, { txHash: event.transaction.hash, blockNumber: event.block.number, timestamp: Number(event.block.timestamp), from: event.transaction.from });
  });

  /**
   * A slot admin moved the slot's recipient or handed the slot over. Later credits name the new recipient, so the
   * slot row follows; what the old recipient was credited stays its own in the escrow.
   */
  const onSlotUpdate = async (
    field: 'recipient' | 'admin',
    { event, context }: { event: { args: Record<string, unknown>; block: { number: bigint; timestamp: bigint }; log: { logIndex: number }; transaction: { hash: Hex } }; context: Ctx },
  ) => {
    const p = await context.db.find(schema.coinPool, { id: lc(event.args.poolId as Hex) });
    if (!p) return;
    const slot = Number(event.args.slotIndex);
    const id = `${p.coin}-${slot}`;
    if (!(await context.db.find(schema.coinFeeSlot, { id }))) return;
    const from = lc((field === 'recipient' ? event.args.oldRecipient : event.args.oldAdmin) as Address);
    const to = lc((field === 'recipient' ? event.args.newRecipient : event.args.newAdmin) as Address);
    await context.db.update(schema.coinFeeSlot, { id }).set(field === 'recipient' ? { recipient: to } : { admin: to });
    await context.db
      .insert(schema.coinFeeSlotUpdate)
      .values({ id: `${event.transaction.hash}-${event.log.logIndex}`, coin: p.coin, slot, field, from, to, timestamp: Number(event.block.timestamp), blockNumber: event.block.number, txHash: event.transaction.hash })
      .onConflictDoNothing();
  };
  ponder.on('LaunchHook:FeeSlotRecipientUpdated', (x) => onSlotUpdate('recipient', x as never));
  ponder.on('LaunchHook:FeeSlotAdminUpdated', (x) => onSlotUpdate('admin', x as never));
}

if (enabledSources().LaunchFeeEscrow) {
  /**
   * `claimFor(recipient, currency)` (anyone) and `claimTo(currency, destination)` (the recipient) pay the recipient's
   * whole balance of `currency` across every pool of the hook.
   */
  ponder.on('LaunchFeeEscrow:Claimed', async ({ event, context }) => {
    await applyCoinClaim(context, event.args.recipient, event.args.currency, event.args.destination, event.args.amount, {
      txHash: event.transaction.hash,
      logIndex: event.log.logIndex,
      blockNumber: event.block.number,
      timestamp: Number(event.block.timestamp),
    });
  });
}
