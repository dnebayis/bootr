/**
 * The start-tick mirror (docs/design/private-launches.md section 2.2, decision D5). Bootr's launch factory opens every
 * new coin at the start tick of the asset it is paired with, and nobody but the factory's owner or price updater moves
 * that tick. Left alone it goes stale: a stock that rose 10% gives a new coin a starting market cap 10% off. The source
 * factory keeps its own start ticks current (some pair moves every two to three days), so this job copies them: on its
 * own clock, apart from the tick and the notifier, it reads both factories and sends the differences.
 *
 * One run:
 *   1. Reads, with multicall: `quoteConfig` of every listed pair on the source factory, and `quoteConfig` and
 *      `quoteRevision` of every listed pair on ours, with our factory's owner, price updater and tick spacing. Five
 *      requests for the 457 pairs (`MULTICALL_BATCH_BYTES`), not one per pair. A read that fails ends the run: nothing
 *      is decided on half a picture.
 *   2. Plans (`planStartTicks`, pure). For every listed pair:
 *        - not registered on ours: nothing (we only follow what we offer; a pair the source has and we do not is not
 *          ours to add);
 *        - registered on ours, not on the source: left alone, and the owner is told (only the owner can take a pair
 *          off, and this job does nothing of the owner's but tick updates);
 *        - both, same start tick: nothing;
 *        - both, different: an update `{quoteToken, newStartTick, expectedRevision}` with OUR revision as read, unless
 *          the move is over `START_TICK_MIRROR_MAX_MOVE_TICKS` or the source's tick is off our tick grid (the factory
 *          would revert the whole batch on it). Those are never sent, and the owner is told.
 *   3. Sends the updates sorted by token address, at most 64 per transaction (the factory's limits), one transaction
 *      at a time through the admin signer, which simulates each, sends it and waits for its receipt. A batch refused
 *      in simulation is not sent and the run goes on to the next batch; a batch that fails after it was sent (or could
 *      not be sent) ends the run. Either way the owner is told and the next run reads the chain again and retries: no
 *      queue is carried over. `expectedRevision` makes a batch built on an old read revert instead of overwriting a
 *      newer value.
 *   4. Looks at the source itself: when its start ticks, taken together, have not changed for
 *      `START_TICK_MIRROR_STALL_DAYS`, the owner is told once per stall.
 *
 * `START_TICK_MIRROR_DRY_RUN`: everything above except the sending; each batch is logged instead.
 *
 * Telling the owner. Each condition is one line in the log (error level) when it starts or changes, and one notice on
 * the platform account (notifications.ts `start_ticks_*`), which reaches the owner in that account's console inbox and
 * on Telegram like the silence alarm does. A condition that stays the same is not said again by this job (the notice's
 * own daily repeat, five at most, is the notifier's), and one that ends closes its notice. Without a platform account
 * in the database the log line is all there is.
 *
 * State (`sv_cursors`, row `START_TICK_STATE`, JSON): what the source's start ticks looked like and when that last
 * changed (the stall clock, which therefore survives a restart; it starts at the job's first read), how many runs in a
 * row could not read, and the key of each condition the owner has been told about. Nothing else is kept: what to send
 * is worked out from the chain on every run.
 */
import { createHash } from 'node:crypto';
import { LAUNCH_PAIRS, LAUNCH_PAIRS_CHAIN_ID } from '@bootr/shared/launch-pairs';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { isAddress, isAddressEqual, type Address, type Hex } from 'viem';
import { launchFactoryAbi } from './abi.js';
import { AdminTxError, type StartTickUpdate } from './admin-signer.js';
import type { SupervisorContext } from './context.js';
import { agents, cursors, notifications, type NotificationEvent } from './db/schema.js';
import { rpcErrorText } from './log.js';
import { raiseNotification, resolveNotification, tickMovePercent, type NotificationData } from './notifications.js';

/** The factory's `MAX_QUOTE_BATCH_SIZE`: updates per transaction. */
export const START_TICK_BATCH = 64;
/** The `sv_cursors` row that holds the job's state. */
export const START_TICK_STATE = 'start-tick-mirror';
/** Calldata bytes per multicall request (viem's `batchSize`): 333 reads of one address each. */
export const MULTICALL_BATCH_BYTES = 12_000;
/** Runs in a row that could not read the chain before the owner is told. */
export const READ_FAILURES_BEFORE_ALERT = 3;
const DAY_MS = 86_400_000;

export interface PairReading {
  token: Address;
  ours: { registered: boolean; tick: number; revision: bigint };
  source: { registered: boolean; tick: number };
}

export interface SkippedPair {
  token: Address;
  from: number;
  to: number;
  /** `|to - from|`, in ticks. */
  move: number;
}

export interface StartTickPlan {
  /** What to send, sorted by token address ascending. */
  updates: StartTickUpdate[];
  /** Further away than the cap: never sent. Sorted like `updates`. */
  capped: SkippedPair[];
  /** The source's tick is off our tick grid: never sent. */
  misaligned: SkippedPair[];
  /** Registered on ours, no longer on the source: left alone. */
  unlisted: Address[];
  /** Listed pairs that are registered on ours. */
  tracked: number;
  /** Tracked pairs whose start tick already equals the source's. */
  equal: number;
}

const byAddress = <T>(key: (v: T) => Address) => (a: T, b: T) => (key(a).toLowerCase() < key(b).toLowerCase() ? -1 : key(a).toLowerCase() > key(b).toLowerCase() ? 1 : 0);

/** The pure part: readings in, plan out. `maxMove` and `tickSpacing` in ticks. */
export function planStartTicks(readings: readonly PairReading[], opts: { maxMove: number; tickSpacing: number }): StartTickPlan {
  const plan: StartTickPlan = { updates: [], capped: [], misaligned: [], unlisted: [], tracked: 0, equal: 0 };
  for (const r of readings) {
    if (!r.ours.registered) continue;
    plan.tracked += 1;
    if (!r.source.registered) {
      plan.unlisted.push(r.token);
      continue;
    }
    if (r.source.tick === r.ours.tick) {
      plan.equal += 1;
      continue;
    }
    const skipped: SkippedPair = { token: r.token, from: r.ours.tick, to: r.source.tick, move: Math.abs(r.source.tick - r.ours.tick) };
    if (skipped.move > opts.maxMove) plan.capped.push(skipped);
    else if (opts.tickSpacing > 0 && r.source.tick % opts.tickSpacing !== 0) plan.misaligned.push(skipped);
    else plan.updates.push({ quoteToken: r.token, newStartTick: r.source.tick, expectedRevision: r.ours.revision });
  }
  plan.updates.sort(byAddress((u) => u.quoteToken));
  plan.capped.sort(byAddress((s) => s.token));
  plan.misaligned.sort(byAddress((s) => s.token));
  plan.unlisted.sort(byAddress((t) => t));
  return plan;
}

/** The updates in transactions of at most `START_TICK_BATCH`, order kept. */
export function batchesOf(updates: readonly StartTickUpdate[], size = START_TICK_BATCH): StartTickUpdate[][] {
  const out: StartTickUpdate[][] = [];
  for (let i = 0; i < updates.length; i += size) out.push(updates.slice(i, i + size));
  return out;
}

/** The source's start ticks as one value: it changes when any listed pair's tick or registration does. */
export function sourceFingerprint(readings: readonly PairReading[]): string {
  const hash = createHash('sha256');
  for (const r of readings) hash.update(`${r.token.toLowerCase()}:${r.source.registered ? r.source.tick : 'x'};`);
  return hash.digest('hex');
}

export interface FactoryReadings {
  owner: Address;
  priceUpdater: Address;
  tickSpacing: number;
  pairs: PairReading[];
}

type Ctx = Pick<SupervisorContext, 'config' | 'chain' | 'db' | 'now' | 'log' | 'adminSigner'>;

/** Step 1: both factories, read with multicall. Throws when any read fails. */
export async function readStartTicks(ctx: Pick<SupervisorContext, 'chain'>, factory: Address, source: Address, tokens: readonly Address[]): Promise<FactoryReadings> {
  const client = ctx.chain.publicClient;
  const read = (address: Address, functionName: string, args: readonly unknown[] = []) => ({ address, abi: launchFactoryAbi, functionName, args });
  const [theirs, ours] = (await Promise.all([
    client.multicall({ contracts: tokens.map((t) => read(source, 'quoteConfig', [t])) as never, allowFailure: false, batchSize: MULTICALL_BATCH_BYTES }),
    client.multicall({
      contracts: [read(factory, 'owner'), read(factory, 'priceUpdater'), read(factory, 'tickSpacing'), ...tokens.flatMap((t) => [read(factory, 'quoteConfig', [t]), read(factory, 'quoteRevision', [t])])] as never,
      allowFailure: false,
      batchSize: MULTICALL_BATCH_BYTES,
    }),
  ])) as unknown as [unknown[], unknown[]];
  if (theirs.length !== tokens.length || ours.length !== 3 + 2 * tokens.length) throw new Error('start ticks: a multicall answered with the wrong number of results');
  const config = (v: unknown) => v as readonly [boolean, number, number];
  return {
    owner: ours[0] as Address,
    priceUpdater: ours[1] as Address,
    tickSpacing: Number(ours[2]),
    pairs: tokens.map((token, i) => {
      const mine = config(ours[3 + 2 * i]);
      const their = config(theirs[i]);
      return { token, ours: { registered: mine[0], tick: Number(mine[2]), revision: BigInt(ours[4 + 2 * i] as bigint) }, source: { registered: their[0], tick: Number(their[2]) } };
    }),
  };
}

// ---------------------------------------------------------------------------
// State and the owner's notices
// ---------------------------------------------------------------------------

type AlertEvent = Extract<NotificationEvent, `start_ticks_${string}`>;

export interface StartTickState {
  /** `sourceFingerprint` of the last run that could read, and when it last differed from the run before (epoch ms). */
  sourceFingerprint: string | null;
  sourceChangedAt: number | null;
  /** Runs in a row that could not read the chain. */
  readFailures: number;
  /** Per notice: the key of the condition the owner has been told about. Absent = not open. */
  alerts: Partial<Record<AlertEvent, string>>;
}

const emptyState = (): StartTickState => ({ sourceFingerprint: null, sourceChangedAt: null, readFailures: 0, alerts: {} });

export async function loadStartTickState(ctx: Pick<SupervisorContext, 'db'>): Promise<StartTickState> {
  const row = await ctx.db.query.cursors.findFirst({ where: eq(cursors.name, START_TICK_STATE) });
  if (!row) return emptyState();
  try {
    const v = JSON.parse(row.value) as Partial<StartTickState> | null;
    const alerts: StartTickState['alerts'] = {};
    for (const [event, key] of Object.entries(v?.alerts ?? {})) if (typeof key === 'string') alerts[event as AlertEvent] = key;
    return {
      sourceFingerprint: typeof v?.sourceFingerprint === 'string' ? v.sourceFingerprint : null,
      sourceChangedAt: typeof v?.sourceChangedAt === 'number' && Number.isFinite(v.sourceChangedAt) ? v.sourceChangedAt : null,
      readFailures: typeof v?.readFailures === 'number' && v.readFailures > 0 ? Math.floor(v.readFailures) : 0,
      alerts,
    };
  } catch {
    return emptyState();
  }
}

async function saveStartTickState(ctx: Pick<SupervisorContext, 'db' | 'now'>, state: StartTickState): Promise<void> {
  const value = JSON.stringify(state);
  const updatedAt = new Date(ctx.now());
  await ctx.db.insert(cursors).values({ name: START_TICK_STATE, value, updatedAt }).onConflictDoUpdate({ target: cursors.name, set: { value, updatedAt } });
}

/** The platform account's agent id (the notices' inbox), or null when the database has none. */
async function platformAgentId(ctx: Pick<SupervisorContext, 'db'>): Promise<string | null> {
  const [row] = await ctx.db
    .select({ agentId: agents.agentId })
    .from(agents)
    .where(and(inArray(agents.status, ['onboarding', 'active']), sql`${agents.config}->>'platform' = 'true'`))
    .orderBy(agents.createdAt)
    .limit(1);
  return row?.agentId ?? null;
}

interface Alert {
  /** Identifies the condition: the same key on the next run is the same condition and is not said again. */
  key: string;
  data: NotificationData;
  /** The log line, said once per key. */
  message: string;
  fields: Record<string, unknown>;
}

/**
 * Brings one notice up to date. `alert` null = the condition is over. A new or changed condition is logged once and its
 * notice starts with a clean send clock (a notice that comes back otherwise inherits the last send and would wait a day).
 */
async function tellOwner(ctx: Ctx, state: StartTickState, inbox: string | null, event: AlertEvent, alert: Alert | null): Promise<void> {
  const told = state.alerts[event];
  if (!alert) {
    if (told !== undefined) {
      delete state.alerts[event];
      ctx.log.info({ event }, 'start ticks: the condition the owner was told about is over');
    }
    if (inbox) await resolveNotification(ctx, inbox, event);
    return;
  }
  const changed = told !== alert.key;
  if (changed) {
    ctx.log.error({ event, ...alert.fields }, alert.message);
    state.alerts[event] = alert.key;
  }
  if (!inbox) return;
  await raiseNotification(ctx, inbox, event, alert.data);
  if (changed) await ctx.db.update(notifications).set({ lastSentAt: null, sendCount: 0, nextAttemptAt: null }).where(and(eq(notifications.agentId, inbox), eq(notifications.event, event), isNull(notifications.resolvedAt)));
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

export type FailureReason = 'reads' | 'not_authorised' | 'simulation' | 'send' | 'receipt';

export interface BatchResult {
  tokens: Address[];
  txHash?: Hex;
  /** The stage that failed (admin-signer.ts `AdminTxError`); absent when it went through or was only logged (dry run). */
  failed?: 'simulation' | 'send' | 'receipt';
}

export interface StartTickReport {
  at: string;
  /** False when the job is not configured or could not read: nothing below is then meaningful. */
  ran: boolean;
  reason?: 'not_configured' | 'no_signer' | 'reads_failed';
  dryRun: boolean;
  /** Listed pairs registered on our factory, and how many of them already equal the source. */
  tracked: number;
  equal: number;
  /** Updates planned, and how many of them were mined. */
  planned: number;
  updated: number;
  batches: BatchResult[];
  capped: number;
  misaligned: number;
  unlisted: number;
  failure: FailureReason | null;
  /** Whole days since the source's start ticks last changed, as far as this job has seen; null before its first read. */
  sourceQuietDays: number | null;
}

let last: StartTickReport | null = null;

/** The latest run of this process, for `/health`. */
export function lastStartTickRun(): StartTickReport | null {
  return last;
}

const baseReport = (ctx: Ctx): StartTickReport => ({ at: new Date(ctx.now()).toISOString(), ran: false, dryRun: ctx.config.START_TICK_MIRROR_DRY_RUN, tracked: 0, equal: 0, planned: 0, updated: 0, batches: [], capped: 0, misaligned: 0, unlisted: 0, failure: null, sourceQuietDays: null });

/**
 * One run of the mirror over `tokens` (the listed pairs). Never throws: a run that cannot read or cannot send says so
 * in its report, tells the owner as described above, and leaves the rest to the next run.
 */
export async function mirrorStartTicks(ctx: Ctx, tokens: readonly Address[] = LAUNCH_PAIRS.map((p) => p.address)): Promise<StartTickReport> {
  const report = baseReport(ctx);
  const factory = ctx.config.BOOTR_LAUNCH_FACTORY_ADDRESS as Address | undefined;
  if (!factory) return (last = { ...report, reason: 'not_configured' });
  const dryRun = ctx.config.START_TICK_MIRROR_DRY_RUN;
  const signer = ctx.adminSigner;
  if (!dryRun && !signer) return (last = { ...report, reason: 'no_signer' });

  let state = emptyState();
  let inbox: string | null = null;
  try {
    state = await loadStartTickState(ctx);
    inbox = await platformAgentId(ctx);
  } catch (err) {
    ctx.log.warn({ err: rpcErrorText(err) }, 'start ticks: the job could not read its own state; this run goes on without it');
  }
  const save = () => saveStartTickState(ctx, state).catch((err) => ctx.log.warn({ err: rpcErrorText(err) }, 'start ticks: the state could not be saved'));
  const tell = (event: AlertEvent, alert: Alert | null) => tellOwner(ctx, state, inbox, event, alert).catch((err) => ctx.log.warn({ event, err: rpcErrorText(err) }, 'start ticks: the notice could not be written'));

  // 1. read
  let readings: FactoryReadings;
  try {
    readings = await readStartTicks(ctx, factory, ctx.config.START_TICK_MIRROR_SOURCE_FACTORY_ADDRESS as Address, tokens);
  } catch (err) {
    state.readFailures += 1;
    ctx.log.warn({ err: rpcErrorText(err), runsInARow: state.readFailures }, 'start ticks: the factories could not be read; nothing was compared or sent');
    if (state.readFailures >= READ_FAILURES_BEFORE_ALERT) {
      await tell('start_ticks_failing', {
        key: 'reads',
        data: { reason: 'reads', runs: state.readFailures },
        message: 'start ticks: the factories could not be read on several runs in a row, so start ticks are not being updated; the owner is told',
        fields: { runsInARow: state.readFailures },
      });
    }
    await save();
    return (last = { ...report, reason: 'reads_failed', failure: 'reads' });
  }
  state.readFailures = 0;

  // 2. plan
  const maxMove = ctx.config.START_TICK_MIRROR_MAX_MOVE_TICKS;
  const plan = planStartTicks(readings.pairs, { maxMove, tickSpacing: readings.tickSpacing });
  const batches = batchesOf(plan.updates);
  Object.assign(report, { ran: true, tracked: plan.tracked, equal: plan.equal, planned: plan.updates.length, capped: plan.capped.length, misaligned: plan.misaligned.length, unlisted: plan.unlisted.length });

  // 3. send
  let failure: FailureReason | null = null;
  const failed: BatchResult[] = [];
  if (batches.length && dryRun) {
    for (const batch of batches) {
      report.batches.push({ tokens: batch.map((u) => u.quoteToken) });
      ctx.log.info({ factory, updates: batch.map((u) => ({ quoteToken: u.quoteToken, newStartTick: u.newStartTick, expectedRevision: u.expectedRevision.toString() })) }, 'start ticks (dry run): this batch would be sent with batchSetQuoteStartTicks; nothing was sent');
    }
  } else if (batches.length && signer) {
    if (!isAddressEqual(signer.address, readings.owner) && !isAddressEqual(signer.address, readings.priceUpdater)) {
      failure = 'not_authorised';
    } else {
      for (const batch of batches) {
        const result: BatchResult = { tokens: batch.map((u) => u.quoteToken) };
        report.batches.push(result);
        try {
          result.txHash = (await signer.setQuoteStartTicks(batch)).txHash;
          report.updated += batch.length;
          ctx.log.info({ factory, txHash: result.txHash, pairs: batch.length }, 'start ticks: a batch of start ticks was set to the source factory’s');
        } catch (err) {
          const stage = err instanceof AdminTxError ? err.stage : 'send';
          result.failed = stage;
          if (err instanceof AdminTxError && err.txHash) result.txHash = err.txHash;
          failed.push(result);
          failure ??= stage;
          ctx.log.warn({ factory, stage, pairs: batch.length, firstToken: batch[0]!.quoteToken, ...(result.txHash ? { txHash: result.txHash } : {}), err: rpcErrorText(err) }, stage === 'simulation' ? 'start ticks: a batch was refused in simulation and was not sent; the next run tries again' : 'start ticks: a batch failed after simulation; the run stops here and the next run tries again');
          // Refused before anything was sent: the other batches are other pairs and may still go. Anything later is
          // a transaction whose fate is not known here, so nothing more is sent on top of it.
          if (stage !== 'simulation') break;
        }
      }
    }
  }
  report.failure = failure;

  // 4. the owner's notices
  const furthest = [...plan.capped].sort((a, b) => b.move - a.move)[0] ?? null;
  const skipped = plan.capped.length + plan.misaligned.length;
  await tell(
    'start_ticks_skipped',
    skipped
      ? {
          key: [...plan.capped.map((s) => `c:${s.token.toLowerCase()}`), ...plan.misaligned.map((s) => `m:${s.token.toLowerCase()}`)].join(','),
          data: { capped: plan.capped.length, misaligned: plan.misaligned.length, cap: maxMove, ...(furthest ? { token: furthest.token, move: furthest.move } : plan.misaligned[0] ? { token: plan.misaligned[0].token } : {}) },
          message: 'start ticks: pairs were left alone because the source factory’s start tick is further away than one update may move a pair, or off our tick grid; the owner is told',
          fields: { maxMoveTicks: maxMove, maxMovePercent: tickMovePercent(maxMove), capped: plan.capped, misaligned: plan.misaligned },
        }
      : null,
  );
  await tell(
    'start_ticks_unlisted',
    plan.unlisted.length
      ? {
          key: plan.unlisted.map((t) => t.toLowerCase()).join(','),
          data: { pairs: plan.unlisted.length, token: plan.unlisted[0]! },
          message: 'start ticks: pairs registered on our launch factory are no longer registered on the source factory; they are left alone and their start ticks will go stale; the owner is told',
          fields: { pairs: plan.unlisted },
        }
      : null,
  );
  await tell(
    'start_ticks_failing',
    failure === 'not_authorised'
      ? {
          key: 'not_authorised',
          data: { reason: 'not_authorised', pairs: plan.updates.length },
          message: 'start ticks: the admin wallet is neither the owner nor the price updater of the launch factory; nothing was sent; the owner is told',
          fields: { factory, admin: signer?.address, owner: readings.owner, priceUpdater: readings.priceUpdater },
        }
      : failure
        ? {
            // The same batch failing the same way on the next run is the same condition.
            key: `${failure}:${failed.map((b) => b.tokens[0]!.toLowerCase()).join(',')}`,
            data: { reason: failure, batches: failed.length, pairs: failed.reduce((n, b) => n + b.tokens.length, 0) },
            message: 'start ticks: updates did not go through; the owner is told and the next run tries again',
            fields: { reason: failure, batches: failed.map((b) => ({ pairs: b.tokens.length, firstToken: b.tokens[0], stage: b.failed, ...(b.txHash ? { txHash: b.txHash } : {}) })) },
          }
        : null,
  );

  // The source itself: has any of its start ticks moved?
  const now = ctx.now();
  const fingerprint = sourceFingerprint(readings.pairs);
  if (state.sourceFingerprint !== fingerprint || state.sourceChangedAt === null) {
    state.sourceFingerprint = fingerprint;
    state.sourceChangedAt = now;
  }
  const quietMs = now - state.sourceChangedAt;
  report.sourceQuietDays = Math.floor(quietMs / DAY_MS);
  const stallDays = ctx.config.START_TICK_MIRROR_STALL_DAYS;
  await tell(
    'start_ticks_stalled',
    stallDays > 0 && quietMs >= stallDays * DAY_MS
      ? {
          // One key per stall: it began when the source last changed.
          key: String(state.sourceChangedAt),
          data: { days: report.sourceQuietDays, since: state.sourceChangedAt },
          message: 'start ticks: the source factory has not changed any start tick for longer than START_TICK_MIRROR_STALL_DAYS; it may have stopped updating; the owner is told once',
          fields: { unchangedSince: new Date(state.sourceChangedAt).toISOString(), days: report.sourceQuietDays, stallDays },
        }
      : null,
  );

  await save();
  ctx.log.info(
    { tracked: report.tracked, equal: report.equal, planned: report.planned, updated: report.updated, transactions: report.batches.filter((b) => b.txHash && !b.failed).length, capped: report.capped, misaligned: report.misaligned, unlisted: report.unlisted, failure, dryRun, sourceQuietDays: report.sourceQuietDays },
    'start ticks: run finished',
  );
  return (last = report);
}

// ---------------------------------------------------------------------------
// The clock
// ---------------------------------------------------------------------------

export interface StartTickMirror {
  /** False when the job did not start (not configured, wrong chain, no signer). */
  started: boolean;
  /** True while a run is in flight. */
  busy(): boolean;
  stop(): void;
}

/**
 * Starts the job: one run now and one every `START_TICK_MIRROR_INTERVAL_MS`, never two at once. It does not start
 * without `BOOTR_LAUNCH_FACTORY_ADDRESS`, on another chain than the pair list's, with an address whose checksum is
 * wrong, or (unless it is a dry run) without the admin signer. Nothing here throws into the caller.
 */
export function scheduleStartTickMirror(ctx: SupervisorContext, tokens?: readonly Address[]): StartTickMirror {
  const off: StartTickMirror = { started: false, busy: () => false, stop: () => undefined };
  const c = ctx.config;
  if (!c.BOOTR_LAUNCH_FACTORY_ADDRESS) return off;
  if (ctx.chain.chainId !== LAUNCH_PAIRS_CHAIN_ID) {
    ctx.log.warn({ chainId: ctx.chain.chainId }, 'start ticks: BOOTR_LAUNCH_FACTORY_ADDRESS is set, but the pair list is for Base mainnet; the job does not start on this chain');
    return off;
  }
  // viem refuses an address whose capitals are not its checksum, on every read: say so once here instead.
  if (!isAddress(c.BOOTR_LAUNCH_FACTORY_ADDRESS) || !isAddress(c.START_TICK_MIRROR_SOURCE_FACTORY_ADDRESS)) {
    ctx.log.error('start ticks: BOOTR_LAUNCH_FACTORY_ADDRESS or START_TICK_MIRROR_SOURCE_FACTORY_ADDRESS is not a valid address (wrong checksum: copy it again, or write it in lower case); the job does not start');
    return off;
  }
  if (!c.START_TICK_MIRROR_DRY_RUN && !ctx.adminSigner) {
    ctx.log.warn('start ticks: BOOTR_LAUNCH_FACTORY_ADDRESS is set, but there is no admin signer (ADMIN_PRIVATE_KEY) to send updates with; the job does not start');
    return off;
  }
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await mirrorStartTicks(ctx, tokens);
    } catch (err) {
      ctx.log.warn({ err: rpcErrorText(err) }, 'start ticks: run failed');
    } finally {
      running = false;
    }
  };
  ctx.log.info({ factory: c.BOOTR_LAUNCH_FACTORY_ADDRESS, source: c.START_TICK_MIRROR_SOURCE_FACTORY_ADDRESS, intervalMs: c.START_TICK_MIRROR_INTERVAL_MS, maxMoveTicks: c.START_TICK_MIRROR_MAX_MOVE_TICKS, stallDays: c.START_TICK_MIRROR_STALL_DAYS, dryRun: c.START_TICK_MIRROR_DRY_RUN }, 'start ticks: the mirror is on');
  void run();
  const timer = setInterval(() => void run(), c.START_TICK_MIRROR_INTERVAL_MS);
  return { started: true, busy: () => running, stop: () => clearInterval(timer) };
}
