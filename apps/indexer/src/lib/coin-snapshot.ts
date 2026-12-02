/**
 * The periodic refresh of coins without an agent, called by the snapshot handler (src/snapshot.ts) after its own work
 * with the ETH/USD it already read: each coin's price-derived and rolling figures as of now (an hour leaving the last
 * 24 changes `volume24hUsd` with no trade), near the chain tip its pool state from the PoolManager too, and the rolling
 * sums on `coinStats`. Rows are written only when something moved. Nothing here writes a table of the agent coins.
 */
import * as schema from 'ponder:schema';
import type { Hex } from 'viem';

import { MULTICALL3_ADDRESS } from '../../abis/Multicall3';
import { PoolManagerAbi } from '../../abis/PoolManager';
import { safeMessage } from '../../rpc-budget';
import { COIN_STATS_ID, coinBuckets, coinMarket, type CoinRow } from './coin-store';
import { indexerEnv } from './env';
import { changedFields } from './patch';
import { decodeLiquidity, decodeSlot0, poolLiquiditySlot, poolStateSlot } from './pool';
import { usd } from './price';
import { marketFields } from './quote';
import { rpcClient } from './rpc';
import type { Ctx } from './store';
import { windowFields } from './windows';

type PoolState = { sqrtPriceX96: bigint; tick: number; liquidity: bigint };

/** Each coin's pool state at `blockNumber`, read through the indexer's own client (a live read no later run repeats). */
async function readPools(blockNumber: bigint, coins: readonly CoinRow[]): Promise<Map<string, PoolState>> {
  const pools = new Map<string, PoolState>();
  const pm = indexerEnv().addresses.uniswap.poolManager;
  const res = await rpcClient().multicall({
    contracts: coins.map((c) => ({ abi: PoolManagerAbi, address: pm, functionName: 'extsload' as const, args: [[poolStateSlot(c.poolId), poolLiquiditySlot(c.poolId)]] as const })) as never,
    multicallAddress: MULTICALL3_ADDRESS,
    allowFailure: true,
    batchSize: 16_384,
    blockNumber,
  });
  coins.forEach((c, i) => {
    const r = res[i] as { status: string; result?: readonly Hex[] };
    if (r?.status !== 'success' || !r.result || r.result.length < 2) return;
    const slot0 = decodeSlot0(r.result[0]!);
    if (slot0.sqrtPriceX96 === 0n) return;
    pools.set(c.id, { sqrtPriceX96: slot0.sqrtPriceX96, tick: slot0.tick, liquidity: decodeLiquidity(r.result[1]!) });
  });
  return pools;
}

export async function coinSnapshot(context: Ctx, at: { now: number; blockNumber: bigint; live: boolean; ethUsd: number }) {
  const coins = await context.db.sql.select().from(schema.coin);
  if (coins.length === 0) return;
  let pools = new Map<string, PoolState>();
  if (at.live) {
    try {
      pools = await readPools(at.blockNumber, coins);
    } catch (err) {
      console.warn(`[indexer] coin snapshot multicall failed at block ${at.blockNumber}: ${safeMessage(err)}`);
    }
  }
  let volume24hUsd = 0;
  let fees24hUsd = 0;
  for (const c0 of coins) {
    const ps = pools.get(c0.id);
    const c: CoinRow = ps ? { ...c0, sqrtPriceX96: ps.sqrtPriceX96, tick: ps.tick, poolLiquidity: ps.liquidity } : c0;
    const market = marketFields(coinMarket(c), at.ethUsd);
    const next = {
      sqrtPriceX96: c.sqrtPriceX96,
      tick: c.tick,
      poolLiquidity: c.poolLiquidity,
      ...market,
      ...windowFields(await coinBuckets(context, c.id), at.now, market.priceUsd),
    };
    const moved = changedFields(c0, next);
    if (Object.keys(moved).length) await context.db.update(schema.coin, { id: c.id }).set(moved);
    volume24hUsd += next.volume24hUsd;
    fees24hUsd += next.fees24hUsd;
  }
  const stats = await context.db.find(schema.coinStats, { id: COIN_STATS_ID });
  if (!stats) return;
  const moved = changedFields(stats, { volume24hUsd: usd(volume24hUsd), fees24hUsd: usd(fees24hUsd), updatedAt: at.now }, ['updatedAt']);
  if (Object.keys(moved).length) await context.db.update(schema.coinStats, { id: COIN_STATS_ID }).set(moved);
}
