/**
 * The periodic refresh of coins without an agent (lib/coin-snapshot.ts): rolling figures that move with time alone,
 * prices at the ETH/USD the snapshot handler read, the pool state near the tip, and writes only when something moved.
 */
import { pad, toHex } from 'viem';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { coinRow } from '../../test/coin-fixtures';
import type { Row } from '../../test/fake-ponder';

vi.mock('ponder:schema', async () => (await import('../../test/fake-ponder')).schemaMock());
vi.mock('ponder', async () => (await import('../../test/fake-ponder')).ponderMock());
const ownClient = vi.hoisted(() => ({ multicall: vi.fn() }));
vi.mock('./rpc', () => ({ rpcClient: () => ownClient }));

const COIN = '0x000000000000000000000000000000000000aaaa';
const POOL = `0x${'a1'.repeat(32)}`;
const NOW = 1_796_300_000;
const HOUR = 3600;
/** 1000 × 2^96: a million units of currency1 per unit of currency0, so with the coin as currency1 of an ETH pool 1e-6 ETH a coin. */
const SQRT_1E6 = 79228162514264337593543950336n * 1000n;

let fake: typeof import('../../test/fake-ponder');
let snap: typeof import('./coin-snapshot');

beforeAll(async () => {
  vi.stubEnv('CHAIN_ID', '8453');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fake = await import('../../test/fake-ponder');
  snap = await import('./coin-snapshot');
});

async function world() {
  const { db, rows } = fake.fakeDb();
  const writes: string[] = [];
  const update = db.update;
  db.update = ((t: { name: string }, k: { id: unknown }) => {
    writes.push(t.name);
    return update(t, k);
  }) as typeof db.update;
  const seed = (table: string, row: Row) => db.insert({ name: table }).values(row);
  await seed('coin', coinRow({ id: COIN, poolId: POOL, sqrtPriceX96: SQRT_1E6, volume24hUsd: 150, volume7dUsd: 150, fees24hUsd: 7.5, trades24h: 3 }));
  await seed('coinWindow', {
    id: COIN,
    buckets: [
      { h: Math.floor((NOW - 30 * HOUR) / HOUR), v: 50, f: 2.5, n: 1, p: 0.002 },
      { h: Math.floor((NOW - 2 * HOUR) / HOUR), v: 100, f: 5, n: 2, p: 0.004 },
    ],
  });
  await seed('coinStats', { id: 'global', coins: 1, volume24hUsd: 150, fees24hUsd: 7.5, updatedAt: NOW - 60 });
  return { db, rows, writes, context: { db } as never };
}

describe('coinSnapshot', () => {
  it('rolls the 24 h figures over with time alone and prices the coin at the given ETH/USD', async () => {
    const w = await world();
    await snap.coinSnapshot(w.context, { now: NOW, blockNumber: 66_000_000n, live: false, ethUsd: 3000 });
    const c = w.rows('coin')[0]!;
    // The trade of 30 hours ago left the last 24 hours; it is still inside the 7 days.
    expect(c).toMatchObject({ volume24hUsd: 100, volume7dUsd: 150, fees24hUsd: 5, trades24h: 2 });
    // sqrtPrice 1000 × 2^96 with the coin as currency1: 1e-6 ETH a coin, 0.003 USD at 3000.
    expect(c.priceQuote).toBeCloseTo(1e-6, 12);
    expect(c.priceUsd).toBeCloseTo(0.003, 9);
    expect(c.marketCapUsd).toBeCloseTo(3_000_000, 3);
    // Against the last price at or before 24 hours ago (0.002).
    expect(c.change24hPct).toBeCloseTo(50, 4);
    expect(w.rows('coinStats')[0]).toMatchObject({ volume24hUsd: 100, fees24hUsd: 5, updatedAt: NOW });
    expect(ownClient.multicall).not.toHaveBeenCalled();
  });

  it('writes nothing when nothing moved', async () => {
    const w = await world();
    await snap.coinSnapshot(w.context, { now: NOW, blockNumber: 66_000_000n, live: false, ethUsd: 3000 });
    expect(w.writes.sort()).toEqual(['coin', 'coinStats']);
    w.writes.length = 0;
    await snap.coinSnapshot(w.context, { now: NOW + 60, blockNumber: 66_000_300n, live: false, ethUsd: 3000 });
    expect(w.writes).toEqual([]);
  });

  it('near the tip reads each pool’s state from the PoolManager, and keeps the stored one when the read fails', async () => {
    const w = await world();
    const sqrt = SQRT_1E6 * 2n;
    const slot0 = pad(toHex(((BigInt(13_800) & 0xffffffn) << 160n) | sqrt), { size: 32 });
    ownClient.multicall.mockResolvedValueOnce([{ status: 'success', result: [slot0, pad(toHex(777n), { size: 32 })] }]);
    await snap.coinSnapshot(w.context, { now: NOW, blockNumber: 66_000_000n, live: true, ethUsd: 3000 });
    expect(w.rows('coin')[0]).toMatchObject({ sqrtPriceX96: sqrt, tick: 13_800, poolLiquidity: 777n });
    expect(w.rows('coin')[0]!.priceQuote).toBeCloseTo(2.5e-7, 13);

    ownClient.multicall.mockRejectedValueOnce(new Error('rate limited'));
    await snap.coinSnapshot(w.context, { now: NOW + 60, blockNumber: 66_000_300n, live: true, ethUsd: 3000 });
    expect(w.rows('coin')[0]).toMatchObject({ sqrtPriceX96: sqrt, tick: 13_800 });
  });

  it('does nothing without coins, and touches no table of the agent coins', async () => {
    const { db, rows } = fake.fakeDb();
    await snap.coinSnapshot({ db } as never, { now: NOW, blockNumber: 1n, live: true, ethUsd: 3000 });
    const w = await world();
    await snap.coinSnapshot(w.context, { now: NOW, blockNumber: 66_000_000n, live: false, ethUsd: 3000 });
    for (const table of fake.TABLES) {
      expect(rows(table), table).toEqual([]);
      expect(w.rows(table), table).toEqual([]);
    }
  });
});
