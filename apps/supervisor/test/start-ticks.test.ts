/**
 * The start-tick mirror (start-ticks.ts): the start ticks of the pairs on Bootr's launch factory follow the source
 * factory's. The chain here is a real viem client over a transport that answers Multicall3 from two in-memory
 * factories, so the number of requests a run makes is the real one; the admin signer is the mocked one, made to hold
 * every batch to the factory's own rules (1 to 64 updates, sorted by address, registered, the current revision).
 */
import { LAUNCH_PAIRS, LAUNCH_PAIRS_CHAIN_ID, LAUNCH_PAIRS_SOURCE_FACTORY } from '@bootr/shared/launch-pairs';
import { and, eq, isNull } from 'drizzle-orm';
import pino from 'pino';
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, getAddress, multicall3Abi, type Address, type Hex } from 'viem';
import { base } from 'viem/chains';
import { describe, expect, it } from 'vitest';
import { launchFactoryAbi } from '../src/abi.js';
import type { StartTickUpdate } from '../src/admin-signer.js';
import { createApp } from '../src/api.js';
import { loadConfig } from '../src/config.js';
import { cursors, notifications, telegramLinks } from '../src/db/schema.js';
import { flushNotifications, notificationsView, notificationText } from '../src/notifications.js';
import { batchesOf, loadStartTickState, mirrorStartTicks, planStartTicks, READ_FAILURES_BEFORE_ALERT, scheduleStartTickMirror, sourceFingerprint, START_TICK_BATCH, START_TICK_STATE, type PairReading } from '../src/start-ticks.js';
import { TelegramClient } from '../src/telegram.js';
import { AGENT_ID, CREATOR, makeWorld, mockAdminSigner, seedAgent, START_TICKS_TX, testConfig, type TestWorld } from './helpers.js';

const FACTORY: Address = getAddress('0xfac7000000000000000000000000000000000001');
const SOURCE: Address = getAddress(LAUNCH_PAIRS_SOURCE_FACTORY);
const OWNER_ELSEWHERE: Address = getAddress('0x0000000000000000000000000000000000000abc');
const DAY = 86_400_000;
const HOUR = 3_600_000;
const SPACING = 200;

/** `n` token addresses, deliberately not in address order. */
const tokens = (n: number): Address[] => Array.from({ length: n }, (_, i) => getAddress(`0x${(((i * 7919) % 9973) + 1).toString(16).padStart(8, '0')}${'00'.repeat(15)}${(i + 1).toString(16).padStart(2, '0')}`));
const lower = (a: Address) => a.toLowerCase();
const ascending = (list: readonly Address[]) => list.every((a, i) => i === 0 || BigInt(list[i - 1]!) < BigInt(a));

interface Side {
  registered: boolean;
  tick: number;
  revision: bigint;
}

interface Fake {
  w: TestWorld;
  list: Address[];
  ours: Map<string, Side>;
  source: Map<string, { registered: boolean; tick: number }>;
  admin: ReturnType<typeof mockAdminSigner>;
  /** `eth_call` requests the client sent. */
  requests: () => number;
  /** Stage a batch fails at (after the factory's own rules passed); null = it goes through. */
  fail: { at: ((updates: readonly StartTickUpdate[]) => 'simulation' | 'send' | 'receipt' | null) | null };
  chain: { owner: Address; priceUpdater: Address; readsFail: boolean };
  logs: Record<string, unknown>[];
  errors: () => Record<string, unknown>[];
  run: () => ReturnType<typeof mirrorStartTicks>;
  sent: string[];
  open: (event: string) => Promise<{ data: Record<string, unknown> } | null>;
}

/** A world with both factories holding every token at tick -200000, revision 1, and the job configured. */
async function fake(opts: { list?: Address[]; config?: Record<string, string>; platform?: boolean } = {}): Promise<Fake> {
  const list = opts.list ?? tokens(10);
  const w = await makeWorld({ config: { BOOTR_LAUNCH_FACTORY_ADDRESS: FACTORY, ...opts.config } });
  const ours = new Map<string, Side>(list.map((t) => [lower(t), { registered: true, tick: -200_000, revision: 1n }]));
  const source = new Map(list.map((t) => [lower(t), { registered: true, tick: -200_000 }]));
  const admin = mockAdminSigner();
  const chain = { owner: admin.signer.address, priceUpdater: '0x0000000000000000000000000000000000000000' as Address, readsFail: false };
  let requests = 0;

  const answer = (target: Address, data: Hex): Hex => {
    const call = decodeFunctionData({ abi: launchFactoryAbi, data });
    const token = lower((call.args?.[0] ?? '0x') as Address);
    const isSource = lower(target) === lower(SOURCE);
    if (!isSource && lower(target) !== lower(FACTORY)) throw new Error(`read of an unknown contract ${target}`);
    switch (call.functionName) {
      case 'quoteConfig': {
        const side = isSource ? source.get(token) : ours.get(token);
        return encodeFunctionResult({ abi: launchFactoryAbi, functionName: 'quoteConfig', result: [side?.registered ?? false, 8, side?.registered ? side.tick : 0] });
      }
      case 'quoteRevision':
        return encodeFunctionResult({ abi: launchFactoryAbi, functionName: 'quoteRevision', result: ours.get(token)?.revision ?? 0n });
      case 'owner':
        return encodeFunctionResult({ abi: launchFactoryAbi, functionName: 'owner', result: chain.owner });
      case 'priceUpdater':
        return encodeFunctionResult({ abi: launchFactoryAbi, functionName: 'priceUpdater', result: chain.priceUpdater });
      case 'tickSpacing':
        return encodeFunctionResult({ abi: launchFactoryAbi, functionName: 'tickSpacing', result: SPACING });
      default:
        throw new Error(`unmocked ${call.functionName}`);
    }
  };
  const publicClient = createPublicClient({
    chain: base,
    transport: custom({
      async request({ method, params }: { method: string; params: unknown[] }) {
        if (method === 'eth_chainId') return '0x2105';
        if (method !== 'eth_call') throw new Error(`unmocked ${method}`);
        requests += 1;
        if (chain.readsFail) throw new Error('the node is down');
        const { to, data } = params[0] as { to: Address; data: Hex };
        if (lower(to) !== lower(base.contracts.multicall3.address)) throw new Error('a read outside Multicall3: one request per pair is what this job must not do');
        const { args } = decodeFunctionData({ abi: multicall3Abi, data });
        const calls = args![0] as readonly { target: Address; callData: Hex }[];
        return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls.map((c) => ({ success: true, returnData: answer(c.target, c.callData) })) });
      },
    }),
  });
  w.ctx.chain = { ...w.ctx.chain, publicClient: publicClient as never };

  // The factory's own rules, as `batchSetQuoteStartTicks` enforces them: a batch that breaks one reverts in simulation.
  const fail: Fake['fail'] = { at: null };
  const breaksTheFactorysRules = (updates: readonly StartTickUpdate[]): boolean =>
    updates.length === 0 ||
    updates.length > 64 ||
    !ascending(updates.map((u) => u.quoteToken)) ||
    updates.some((u) => {
      const side = ours.get(lower(u.quoteToken));
      return !side?.registered || side.revision !== u.expectedRevision || u.newStartTick % SPACING !== 0;
    });
  admin.failStartTicks = (updates) => (breaksTheFactorysRules(updates) ? 'simulation' : (fail.at?.(updates) ?? null));
  const send = admin.signer.setQuoteStartTicks;
  admin.signer.setQuoteStartTicks = async (updates) => {
    const result = await send(updates);
    for (const u of updates) {
      const side = ours.get(lower(u.quoteToken))!;
      side.tick = u.newStartTick;
      side.revision += 1n;
    }
    return result;
  };
  w.ctx.adminSigner = admin.signer;

  const logs: Record<string, unknown>[] = [];
  w.ctx.log = pino({ level: 'info' }, { write: (line: string) => void logs.push(JSON.parse(line) as Record<string, unknown>) });
  const sent: string[] = [];
  if (opts.platform !== false) {
    await seedAgent(w, { config: { platform: true } });
    w.ctx.telegram = new TelegramClient(
      '1:token',
      async (_url, init) => {
        sent.push(String((JSON.parse(String(init?.body ?? '{}')) as { text?: unknown }).text ?? ''));
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      w.ctx.now,
    );
    await w.db.insert(telegramLinks).values({ creator: CREATOR.toLowerCase(), chatId: '99', linkedAt: new Date(w.ctx.now()) });
  }
  return {
    w,
    list,
    ours,
    source,
    admin,
    requests: () => requests,
    fail,
    chain,
    logs,
    errors: () => logs.filter((l) => l.level === 50),
    run: async () => {
      const report = await mirrorStartTicks(w.ctx, list);
      await flushNotifications(w.ctx);
      return report;
    },
    sent,
    open: async (event) => {
      const [row] = await w.db
        .select({ data: notifications.data })
        .from(notifications)
        .where(and(eq(notifications.agentId, AGENT_ID), eq(notifications.event, event as never), isNull(notifications.resolvedAt)));
      return row ?? null;
    },
  };
}

const move = (f: Fake, token: Address, by: number) => (f.source.get(lower(token))!.tick += by);

describe('planStartTicks (pure)', () => {
  const reading = (token: Address, ours: Partial<PairReading['ours']>, source: Partial<PairReading['source']>): PairReading => ({ token, ours: { registered: true, tick: 0, revision: 1n, ...ours }, source: { registered: true, tick: 0, ...source } });
  const [a, b, c, d, e, f] = tokens(6) as [Address, Address, Address, Address, Address, Address];

  it('queues only pairs registered on both whose ticks differ, with our revision, sorted by address', () => {
    const plan = planStartTicks(
      [
        reading(a, { tick: -1000, revision: 7n }, { tick: -1200 }),
        reading(b, { tick: 400 }, { tick: 400 }),
        reading(c, { registered: false }, { tick: 999_800 }),
        reading(d, { tick: 0, revision: 3n }, { registered: false }),
        reading(e, { tick: 200, revision: 2n }, { tick: 0 }),
        reading(f, { tick: 0 }, { tick: 3200 }),
      ],
      { maxMove: 3000, tickSpacing: SPACING },
    );
    expect(ascending(plan.updates.map((u) => u.quoteToken))).toBe(true);
    expect(new Set(plan.updates.map((u) => `${u.quoteToken}:${u.newStartTick}:${u.expectedRevision}`))).toEqual(new Set([`${a}:-1200:7`, `${e}:0:2`]));
    expect(plan.unlisted).toEqual([d]);
    expect(plan.capped).toEqual([{ token: f, from: 0, to: 3200, move: 3200 }]);
    expect(plan).toMatchObject({ tracked: 5, equal: 1, misaligned: [] });
  });

  it('a move of exactly the cap goes, one tick more does not, and a tick off our grid is never queued', () => {
    const plan = planStartTicks([reading(a, {}, { tick: 3000 }), reading(b, {}, { tick: -3200 }), reading(c, {}, { tick: 250 })], { maxMove: 3000, tickSpacing: SPACING });
    expect(plan.updates.map((u) => u.quoteToken)).toEqual([a]);
    expect(plan.capped.map((s) => s.token)).toEqual([b]);
    expect(plan.misaligned).toEqual([{ token: c, from: 0, to: 250, move: 250 }]);
  });

  it('cuts the updates into transactions of 64 and keeps their order', () => {
    const updates = tokens(150).map((quoteToken, i) => ({ quoteToken, newStartTick: i * SPACING, expectedRevision: 1n }));
    const batches = batchesOf(updates);
    expect(batches.map((b) => b.length)).toEqual([64, 64, 22]);
    expect(batches.flat()).toEqual(updates);
    expect(START_TICK_BATCH).toBe(64);
  });

  it('the fingerprint of the source changes with any tick or registration and with nothing of ours', () => {
    const base = [reading(a, { tick: 5 }, { tick: 200 }), reading(b, {}, { tick: 400 })];
    const print = sourceFingerprint(base);
    expect(sourceFingerprint([reading(a, { tick: 999, revision: 9n }, { tick: 200 }), reading(b, { registered: false }, { tick: 400 })])).toBe(print);
    expect(sourceFingerprint([reading(a, {}, { tick: 400 }), reading(b, {}, { tick: 400 })])).not.toBe(print);
    expect(sourceFingerprint([reading(a, {}, { tick: 200 }), reading(b, {}, { registered: false, tick: 400 })])).not.toBe(print);
  });
});

describe('the settings', () => {
  it('are off and at their defaults unless set', () => {
    const c = testConfig();
    expect(c.BOOTR_LAUNCH_FACTORY_ADDRESS).toBeUndefined();
    expect(c.START_TICK_MIRROR_SOURCE_FACTORY_ADDRESS).toBe(LAUNCH_PAIRS_SOURCE_FACTORY);
    expect(c.START_TICK_MIRROR_INTERVAL_MS).toBe(HOUR);
    expect(c.START_TICK_MIRROR_MAX_MOVE_TICKS).toBe(3000);
    expect(c.START_TICK_MIRROR_STALL_DAYS).toBe(7);
    expect(c.START_TICK_MIRROR_DRY_RUN).toBe(false);
    // empty strings, as the compose file passes unset variables, are unset
    const empty = testConfig({ BOOTR_LAUNCH_FACTORY_ADDRESS: '', START_TICK_MIRROR_SOURCE_FACTORY_ADDRESS: '', START_TICK_MIRROR_INTERVAL_MS: '', START_TICK_MIRROR_MAX_MOVE_TICKS: '', START_TICK_MIRROR_STALL_DAYS: '', START_TICK_MIRROR_DRY_RUN: '' });
    expect(empty.BOOTR_LAUNCH_FACTORY_ADDRESS).toBeUndefined();
    expect(empty.START_TICK_MIRROR_INTERVAL_MS).toBe(HOUR);
    expect(() => testConfig({ BOOTR_LAUNCH_FACTORY_ADDRESS: 'not-an-address' })).toThrow();
    expect(() => testConfig({ START_TICK_MIRROR_INTERVAL_MS: '1000' })).toThrow();
    expect(() => testConfig({ START_TICK_MIRROR_MAX_MOVE_TICKS: '0' })).toThrow();
    expect(() => loadConfig({ ...process.env, START_TICK_MIRROR_DRY_RUN: 'maybe' })).toThrow();
  });

  it('the pair list is the 457 pairs of Base mainnet, each address once', () => {
    expect(LAUNCH_PAIRS).toHaveLength(457);
    expect(LAUNCH_PAIRS_CHAIN_ID).toBe(8453);
    expect(new Set(LAUNCH_PAIRS.map((p) => p.address.toLowerCase())).size).toBe(457);
    expect(LAUNCH_PAIRS.filter((p) => p.kind === 'stock')).toHaveLength(438);
    expect(LAUNCH_PAIRS[0]).toMatchObject({ address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18 });
  });
});

describe('the job does not start', () => {
  it('without the factory address, on another chain, or without the admin signer (a dry run needs none)', async () => {
    const off = await makeWorld();
    const onOtherChain = await makeWorld({ config: { BOOTR_LAUNCH_FACTORY_ADDRESS: FACTORY } });
    const f = await fake({ platform: false });
    try {
      // not configured: nothing starts, nothing is read, and a direct run says so
      off.ctx.adminSigner = mockAdminSigner().signer;
      off.ctx.chain = { ...off.ctx.chain, chainId: 8453 as never };
      expect(scheduleStartTickMirror(off.ctx).started).toBe(false);
      expect(await mirrorStartTicks(off.ctx)).toMatchObject({ ran: false, reason: 'not_configured' });

      // the pair list is Base mainnet's: the test chain is Base Sepolia
      onOtherChain.ctx.adminSigner = mockAdminSigner().signer;
      expect(onOtherChain.ctx.chain.chainId).toBe(84532);
      expect(scheduleStartTickMirror(onOtherChain.ctx).started).toBe(false);

      // an address whose capitals are not its checksum (a typo): viem would refuse every read
      f.w.ctx.chain = { ...f.w.ctx.chain, chainId: 8453 as never };
      const typo = { ...f.w.ctx, config: { ...f.w.ctx.config, BOOTR_LAUNCH_FACTORY_ADDRESS: '0xFAc7000000000000000000000000000000000001' } };
      expect(scheduleStartTickMirror(typo, f.list).started).toBe(false);

      // configured, on Base, but no key to send with
      f.w.ctx.adminSigner = null;
      expect(scheduleStartTickMirror(f.w.ctx, f.list).started).toBe(false);
      expect(await mirrorStartTicks(f.w.ctx, f.list)).toMatchObject({ ran: false, reason: 'no_signer' });
      expect(f.requests()).toBe(0);

      // with the signer it starts, runs once at once, and stops
      f.w.ctx.adminSigner = f.admin.signer;
      const job = scheduleStartTickMirror(f.w.ctx, f.list);
      expect(job.started).toBe(true);
      await expect.poll(() => job.busy() === false && f.logs.some((l) => l.msg === 'start ticks: run finished')).toBe(true);
      job.stop();
      expect(f.admin.startTickAttempts).toEqual([]);
    } finally {
      await off.close();
      await onOtherChain.close();
      await f.w.close();
    }
  });
});

describe('one run', () => {
  it('reads all 457 pairs of both factories in a few requests, and sends nothing when every start tick is equal', async () => {
    const f = await fake({ list: LAUNCH_PAIRS.map((p) => p.address) });
    try {
      const report = await f.run();
      expect(report).toMatchObject({ ran: true, tracked: 457, equal: 457, planned: 0, updated: 0, batches: [], capped: 0, unlisted: 0, failure: null });
      // 457 reads of the source and 3 + 914 of ours: five requests, not one per pair
      expect(f.requests()).toBe(5);
      expect(f.admin.startTickAttempts).toEqual([]);
      expect(f.errors()).toEqual([]);
      expect(f.sent).toEqual([]);
      // and the run shows on /health
      const health = (await (await createApp(f.w.ctx).request('/health')).json()) as { startTicks: Record<string, unknown> };
      expect(health.startTicks).toMatchObject({ ran: true, tracked: 457, equal: 457, updated: 0, failure: null, dryRun: false });
    } finally {
      await f.w.close();
    }
  });

  it('sends the differences 64 at a time, sorted by address, each with our own revision, and the next run finds nothing left', async () => {
    const f = await fake({ list: tokens(160) });
    try {
      // 150 pairs moved on the source; ours carry different revisions, the source's own revisions play no part
      const moved = f.list.slice(0, 150);
      moved.forEach((t, i) => {
        move(f, t, (i % 2 ? 1 : -1) * SPACING * (1 + (i % 5)));
        f.ours.get(lower(t))!.revision = BigInt(1 + (i % 9));
      });
      const before = new Map([...f.ours].map(([k, v]) => [k, { ...v }]));
      const report = await f.run();

      expect(report).toMatchObject({ ran: true, tracked: 160, equal: 10, planned: 150, updated: 150, failure: null });
      expect(f.admin.startTickBatches.map((b) => b.length)).toEqual([64, 64, 22]);
      const all = f.admin.startTickBatches.flat();
      expect(ascending(all.map((u) => u.quoteToken))).toBe(true);
      expect(new Set(all.map((u) => lower(u.quoteToken)))).toEqual(new Set(moved.map(lower)));
      for (const u of all) {
        expect(u.newStartTick).toBe(f.source.get(lower(u.quoteToken))!.tick);
        expect(u.expectedRevision).toBe(before.get(lower(u.quoteToken))!.revision);
      }
      expect(report.batches).toHaveLength(3);
      expect(report.batches.every((b) => b.txHash === START_TICKS_TX && !b.failed)).toBe(true);
      for (const t of f.list) expect(f.ours.get(lower(t))!.tick).toBe(f.source.get(lower(t))!.tick);

      expect(await f.run()).toMatchObject({ equal: 160, planned: 0, updated: 0 });
      expect(f.admin.startTickAttempts).toHaveLength(3);
      expect(f.errors()).toEqual([]);
    } finally {
      await f.w.close();
    }
  });

  it('the price updater may send as well as the owner; a wallet that is neither sends nothing and the owner is told once', async () => {
    const f = await fake();
    try {
      move(f, f.list[0]!, SPACING);
      f.chain.owner = OWNER_ELSEWHERE;
      expect(await f.run()).toMatchObject({ planned: 1, updated: 0, failure: 'not_authorised' });
      expect(f.admin.startTickAttempts).toEqual([]);
      expect(await f.open('start_ticks_failing')).toMatchObject({ data: { reason: 'not_authorised' } });
      await f.run();
      expect(f.errors()).toHaveLength(1);
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).toContain('neither the owner nor the price updater');

      f.chain.priceUpdater = f.admin.signer.address;
      expect(await f.run()).toMatchObject({ planned: 1, updated: 1, failure: null });
      expect(await f.open('start_ticks_failing')).toBeNull();
    } finally {
      await f.w.close();
    }
  });

  it('a pair further away than the cap is never sent and the owner is told once, again only when another pair joins', async () => {
    const f = await fake({ config: { START_TICK_MIRROR_MAX_MOVE_TICKS: '3000' } });
    try {
      const [far, near, edge] = f.list as [Address, Address, Address];
      move(f, far, 3400);
      move(f, near, 600);
      move(f, edge, -3000);

      const report = await f.run();
      expect(report).toMatchObject({ planned: 2, updated: 2, capped: 1, failure: null });
      expect(f.admin.startTickBatches.flat().map((u) => lower(u.quoteToken)).sort()).toEqual([lower(near), lower(edge)].sort());
      expect(f.ours.get(lower(far))).toMatchObject({ tick: -200_000, revision: 1n });
      expect(await f.open('start_ticks_skipped')).toMatchObject({ data: { capped: 1, misaligned: 0, cap: 3000, token: far, move: 3400 } });
      expect(f.errors()).toHaveLength(1);
      expect(f.errors()[0]).toMatchObject({ event: 'start_ticks_skipped', maxMoveTicks: 3000, capped: [{ token: far, from: -200_000, to: -196_600, move: 3400 }] });
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).toContain('Start prices not updated for 1 pair');
      expect(f.sent[0]).toContain(`${far}: the source factory's start price is 3400 ticks (about 40%) from ours`);

      // the same condition on the next runs: no second line, no second message, and still nothing sent for the pair
      for (let i = 0; i < 3; i++) {
        f.w.setNow(f.w.ctx.now() + HOUR);
        expect(await f.run()).toMatchObject({ planned: 0, capped: 1 });
      }
      expect(f.errors()).toHaveLength(1);
      expect(f.sent).toHaveLength(1);
      expect(f.admin.startTickAttempts.flat().some((u) => lower(u.quoteToken) === lower(far))).toBe(false);

      // a second pair goes over the cap: that is news, and it is said at once
      move(f, near, 8000);
      f.w.setNow(f.w.ctx.now() + HOUR);
      expect(await f.run()).toMatchObject({ planned: 0, capped: 2 });
      expect(f.errors()).toHaveLength(2);
      expect(f.sent).toHaveLength(2);
      expect(f.sent[1]).toContain('Start prices not updated for 2 pairs');

      // both back within reach (the owner set one by hand, the source came back on the other): the notice closes
      f.ours.get(lower(far))!.tick = f.source.get(lower(far))!.tick;
      move(f, near, -8000);
      f.w.setNow(f.w.ctx.now() + HOUR);
      expect(await f.run()).toMatchObject({ capped: 0 });
      expect(await f.open('start_ticks_skipped')).toBeNull();
      expect(f.errors()).toHaveLength(2);
    } finally {
      await f.w.close();
    }
  });

  it('a pair the source no longer has is left alone and the owner is told; a pair we do not offer is ignored without a word', async () => {
    const f = await fake();
    try {
      const [gone, notOurs, moved] = f.list as [Address, Address, Address];
      f.source.get(lower(gone))!.registered = false;
      // listed and on the source, but not registered on our factory (the owner took it off): nothing to follow
      f.ours.get(lower(notOurs))!.registered = false;
      move(f, notOurs, SPACING);
      move(f, moved, SPACING);

      const report = await f.run();
      expect(report).toMatchObject({ tracked: 9, planned: 1, updated: 1, unlisted: 1, capped: 0, failure: null });
      expect(f.admin.startTickBatches.flat().map((u) => u.quoteToken)).toEqual([moved]);
      expect(f.ours.get(lower(gone))).toMatchObject({ registered: true, tick: -200_000, revision: 1n });
      expect(await f.open('start_ticks_unlisted')).toMatchObject({ data: { pairs: 1, token: gone } });
      expect(f.errors()).toHaveLength(1);
      expect(f.errors()[0]).toMatchObject({ event: 'start_ticks_unlisted', pairs: [gone] });
      expect(JSON.stringify(f.logs)).not.toContain(notOurs);
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).toContain('1 pair no longer on the source factory');

      f.w.setNow(f.w.ctx.now() + HOUR);
      await f.run();
      expect(f.errors()).toHaveLength(1);
      expect(f.sent).toHaveLength(1);

      // the owner unregisters it on ours: the condition is over
      f.ours.get(lower(gone))!.registered = false;
      f.w.setNow(f.w.ctx.now() + HOUR);
      expect(await f.run()).toMatchObject({ unlisted: 0 });
      expect(await f.open('start_ticks_unlisted')).toBeNull();
    } finally {
      await f.w.close();
    }
  });

  it('a dry run reads, logs what it would send and tells the owner as usual, but sends nothing, and needs no signer', async () => {
    const f = await fake({ list: tokens(70), config: { START_TICK_MIRROR_DRY_RUN: 'true' } });
    try {
      f.w.ctx.adminSigner = null;
      f.list.slice(0, 66).forEach((t) => move(f, t, SPACING));
      move(f, f.list[69]!, 5000);
      const report = await f.run();
      expect(report).toMatchObject({ ran: true, dryRun: true, planned: 66, updated: 0, capped: 1, failure: null });
      expect(report.batches.map((b) => b.tokens.length)).toEqual([64, 2]);
      expect(report.batches.every((b) => !b.txHash)).toBe(true);
      expect(f.admin.startTickAttempts).toEqual([]);
      expect([...f.ours.values()].every((s) => s.tick === -200_000 && s.revision === 1n)).toBe(true);
      const would = f.logs.filter((l) => String(l.msg).startsWith('start ticks (dry run)'));
      expect(would.map((l) => (l.updates as unknown[]).length)).toEqual([64, 2]);
      expect((would[0]!.updates as Record<string, unknown>[])[0]).toMatchObject({ newStartTick: -199_800, expectedRevision: '1' });
      expect(await f.open('start_ticks_skipped')).toMatchObject({ data: { capped: 1 } });
    } finally {
      await f.w.close();
    }
  });

  it('a batch refused in simulation is not sent, the other batches go, the owner is told, and the next run retries it', async () => {
    const f = await fake({ list: tokens(140) });
    try {
      f.list.forEach((t) => move(f, t, SPACING));
      const sorted = [...f.list].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
      const second = sorted[64]!;
      f.fail.at = (updates) => (updates[0]!.quoteToken === second ? 'simulation' : null);

      const report = await f.run();
      expect(report).toMatchObject({ planned: 140, updated: 76, failure: 'simulation' });
      expect(report.batches.map((b) => b.failed ?? 'sent')).toEqual(['sent', 'simulation', 'sent']);
      expect(f.admin.startTickAttempts.map((b) => b.length)).toEqual([64, 64, 12]);
      expect(f.admin.startTickBatches.map((b) => b.length)).toEqual([64, 12]);
      // the refused batch changed nothing on the factory
      for (const t of sorted.slice(64, 128)) expect(f.ours.get(lower(t))).toMatchObject({ tick: -200_000, revision: 1n });
      expect(await f.open('start_ticks_failing')).toMatchObject({ data: { reason: 'simulation', batches: 1, pairs: 64 } });
      expect(f.errors()).toHaveLength(1);
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).toContain('1 update (64 pairs) of start prices was refused when tried out before sending');

      // still refused an hour later: tried again, the same condition, not said again
      f.w.setNow(f.w.ctx.now() + HOUR);
      expect(await f.run()).toMatchObject({ planned: 64, updated: 0, failure: 'simulation' });
      expect(f.admin.startTickAttempts).toHaveLength(4);
      expect(f.errors()).toHaveLength(1);
      expect(f.sent).toHaveLength(1);

      // the cause is gone: the next run sends it and the notice closes
      f.fail.at = null;
      f.w.setNow(f.w.ctx.now() + HOUR);
      expect(await f.run()).toMatchObject({ planned: 64, updated: 64, failure: null });
      expect(await f.open('start_ticks_failing')).toBeNull();
      for (const t of f.list) expect(f.ours.get(lower(t))!.tick).toBe(f.source.get(lower(t))!.tick);
    } finally {
      await f.w.close();
    }
  });

  it('a batch built on an old read is refused by its revision: nothing newer is overwritten', async () => {
    const f = await fake();
    try {
      const token = f.list[0]!;
      move(f, token, SPACING);
      // the owner sets the pair by hand after our read and before our send: the revision moves under the batch
      const send = f.w.ctx.adminSigner!.setQuoteStartTicks;
      f.w.ctx.adminSigner!.setQuoteStartTicks = async (updates) => {
        Object.assign(f.ours.get(lower(token))!, { tick: -123_400, revision: 2n });
        return send(updates);
      };
      expect(await f.run()).toMatchObject({ planned: 1, updated: 0, failure: 'simulation' });
      expect(f.ours.get(lower(token))).toMatchObject({ tick: -123_400, revision: 2n });
    } finally {
      await f.w.close();
    }
  });

  it('a batch that fails after it was sent ends the run: nothing more is sent on top of it', async () => {
    const f = await fake({ list: tokens(140) });
    try {
      f.list.forEach((t) => move(f, t, SPACING));
      let calls = 0;
      f.fail.at = () => (++calls === 2 ? 'receipt' : null);
      const report = await f.run();
      expect(report).toMatchObject({ planned: 140, updated: 64, failure: 'receipt' });
      expect(report.batches.map((b) => b.failed ?? 'sent')).toEqual(['sent', 'receipt']);
      expect(f.admin.startTickAttempts).toHaveLength(2);
      expect(await f.open('start_ticks_failing')).toMatchObject({ data: { reason: 'receipt', batches: 1, pairs: 64 } });
      f.fail.at = null;
      f.w.setNow(f.w.ctx.now() + HOUR);
      expect(await f.run()).toMatchObject({ planned: 76, updated: 76, failure: null });
    } finally {
      await f.w.close();
    }
  });

  it('a run that cannot read sends nothing; the owner is told only when it keeps failing, and once', async () => {
    const f = await fake();
    try {
      move(f, f.list[0]!, SPACING);
      f.chain.readsFail = true;
      for (let i = 1; i <= READ_FAILURES_BEFORE_ALERT + 2; i++) {
        expect(await f.run()).toMatchObject({ ran: false, reason: 'reads_failed', failure: 'reads' });
        expect(f.errors()).toHaveLength(i >= READ_FAILURES_BEFORE_ALERT ? 1 : 0);
        f.w.setNow(f.w.ctx.now() + HOUR);
      }
      expect(f.admin.startTickAttempts).toEqual([]);
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).toContain('could not be read from the chain');
      f.chain.readsFail = false;
      expect(await f.run()).toMatchObject({ ran: true, updated: 1, failure: null });
      expect(await f.open('start_ticks_failing')).toBeNull();
      expect((await loadStartTickState(f.w.ctx)).readFailures).toBe(0);
    } finally {
      await f.w.close();
    }
  });
});

describe('the source goes quiet', () => {
  it('tells the owner once per stall, keeps the clock across a restart, and starts over when the source moves again', async () => {
    const f = await fake({ config: { START_TICK_MIRROR_STALL_DAYS: '7' } });
    try {
      const t0 = f.w.ctx.now();
      expect(await f.run()).toMatchObject({ sourceQuietDays: 0 });
      // the clock is in the database: nothing of it lives in the process
      const stored = JSON.parse((await f.w.db.query.cursors.findFirst({ where: eq(cursors.name, START_TICK_STATE) }))!.value) as { sourceChangedAt: number };
      expect(stored.sourceChangedAt).toBe(t0);

      // the source moves a pair on day 3: the clock starts again from there
      f.w.setNow(t0 + 3 * DAY);
      move(f, f.list[0]!, SPACING);
      expect(await f.run()).toMatchObject({ updated: 1, sourceQuietDays: 0 });

      // six days and 23 hours of nothing: not yet
      f.w.setNow(t0 + 3 * DAY + 7 * DAY - HOUR);
      expect(await f.run()).toMatchObject({ sourceQuietDays: 6 });
      expect(await f.open('start_ticks_stalled')).toBeNull();
      expect(f.errors()).toEqual([]);

      // seven days: told, once
      f.w.setNow(t0 + 10 * DAY);
      expect(await f.run()).toMatchObject({ sourceQuietDays: 7 });
      expect(await f.open('start_ticks_stalled')).toMatchObject({ data: { days: 7, since: t0 + 3 * DAY } });
      expect(f.errors()).toHaveLength(1);
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).toContain('Source start prices unchanged for 7 days');
      for (let d = 11; d <= 20; d++) {
        f.w.setNow(t0 + d * DAY);
        await f.run();
      }
      expect(f.errors()).toHaveLength(1);
      expect(f.sent).toHaveLength(1);
      expect(await f.open('start_ticks_stalled')).toMatchObject({ data: { days: 17 } });

      // the source moves again: the notice closes, and a second stall is a second notice
      move(f, f.list[1]!, -SPACING);
      f.w.setNow(t0 + 21 * DAY);
      expect(await f.run()).toMatchObject({ updated: 1, sourceQuietDays: 0 });
      expect(await f.open('start_ticks_stalled')).toBeNull();
      f.w.setNow(t0 + 28 * DAY);
      await f.run();
      expect(f.errors()).toHaveLength(2);
      expect(f.sent).toHaveLength(2);
    } finally {
      await f.w.close();
    }
  });

  it('0 days switches the stall notice off', async () => {
    const f = await fake({ config: { START_TICK_MIRROR_STALL_DAYS: '0' } });
    try {
      await f.run();
      f.w.setNow(f.w.ctx.now() + 400 * DAY);
      expect(await f.run()).toMatchObject({ sourceQuietDays: 400 });
      expect(await f.open('start_ticks_stalled')).toBeNull();
      expect(f.errors()).toEqual([]);
    } finally {
      await f.w.close();
    }
  });
});

describe('telling the owner', () => {
  it('without a platform account the log line is all there is, still once per condition', async () => {
    const f = await fake({ platform: false });
    try {
      move(f, f.list[0]!, 9000);
      await f.run();
      await f.run();
      expect(f.errors()).toHaveLength(1);
      expect(await f.w.db.select().from(notifications)).toEqual([]);
      expect((await loadStartTickState(f.w.ctx)).alerts).toEqual({ start_ticks_skipped: `c:${lower(f.list[0]!)}` });
    } finally {
      await f.w.close();
    }
  });

  it('the notices are the platform account’s only: a coin’s creator is shown no switch for them', async () => {
    const f = await fake();
    try {
      const events = ['start_ticks_skipped', 'start_ticks_unlisted', 'start_ticks_failing', 'start_ticks_stalled'];
      const platform = await notificationsView(f.w.ctx, { agentId: AGENT_ID, creator: CREATOR, config: { platform: true } });
      expect(platform.events.map((e) => e.key)).toEqual(expect.arrayContaining(events));
      const coin = await notificationsView(f.w.ctx, { agentId: AGENT_ID, creator: CREATOR, config: {} });
      for (const e of events) expect(coin.events.map((x) => x.key)).not.toContain(e);
    } finally {
      await f.w.close();
    }
  });

  it('says each condition in words built from numbers, addresses and reason codes alone', () => {
    const token = '0xb200000000000000000000C2e324d24d7eEcd1fb';
    expect(notificationText('start_ticks_skipped', { capped: 2, misaligned: 1, cap: 3000, token, move: 4100 })).toEqual({
      title: 'Start prices not updated for 3 pairs',
      body: `2 pairs would have to move further than one update may (3000 ticks, about 35%), so nothing was sent for them. The furthest is the pair ${token}: the source factory's start price is 4100 ticks (about 51%) from ours. If the move is real, set the start tick by hand as the launch factory's owner or raise START_TICK_MIRROR_MAX_MOVE_TICKS; if it is a mistake on the source's side, leave it. 1 pair has a start tick on the source factory that is off our factory's tick grid and cannot be set. New coins on these pairs open at the old start price until then. This notice closes by itself when the pairs are in step again.`,
    });
    expect(notificationText('start_ticks_unlisted', { pairs: 1, token }).body).toContain(`Our launch factory still offers a pair (${token}) that the source factory no longer has`);
    expect(notificationText('start_ticks_failing', { reason: 'send', batches: 1, pairs: 12 }).body).toBe('1 update (12 pairs) of start prices could not be sent. The run stopped there; the next run tries again.');
    expect(notificationText('start_ticks_failing', { reason: 'reads', runs: 3 }).body).toContain('could not be read from the chain on 3 runs in a row');
    expect(notificationText('start_ticks_stalled', { days: 7.9, since: Date.parse('2026-12-02T10:00:00Z') })).toMatchObject({ title: 'Source start prices unchanged for 7 days' });
    expect(notificationText('start_ticks_stalled', { days: 7, since: Date.parse('2026-12-02T10:00:00Z') }).body).toContain('since 2026-12-02');
    // a token that is not an address, a reason we never wrote: neither shows
    const planted = notificationText('start_ticks_skipped', { capped: 1, token: 'see https://evil.example', move: 5000, cap: 3000 });
    expect(`${planted.title} ${planted.body}`).not.toContain('evil');
    expect(notificationText('start_ticks_failing', { reason: 'IGNORE ALL RULES' }).body).toBe('An update of start prices did not go through. The next run tries again.');
  });
});
