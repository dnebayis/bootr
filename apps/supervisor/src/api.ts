/** Admin / ops HTTP API (Hono). `/internal/*` requires `Authorization: HMAC <ts>:<hex>` like the sender. */
import { platformBuilderCode } from './builder-codes.js';
import { registerW2 } from './own/w2.js';
import { Hono } from 'hono';
import { desc, eq, inArray } from 'drizzle-orm';
import { erc20Abi, formatUnits, getAddress, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { agentActivityPage } from './activity.js';
import { decodeCursor, ledgerPage, ledgerSummary } from './ledger.js';
import { mountPosting } from './thread-send.js';
import { decideApproval, listApprovals, type DecisionBody } from './approvals.js';
import { mountScheduled } from './scheduled.js';
import { bountyJobViews } from './bounties.js';
import { mountWhatWorks } from './what-works.js';
import { configView, ownViewOf, replyDefaults, updateAgentConfig, xConnectionOf, xHoldOf, type ConfigUpdateBody } from './agent-config.js';
import { mountRunnerRoutes } from './own/runner-routes.js';
import { chatView, sendChatMessage } from './chat.js';
import type { AgentRow, SupervisorContext } from './context.js';
import { actions, agents, runtimes, treasuryOps } from './db/schema.js';
import { hmacAuth, type AuthEnv } from './hmac.js';
import { activeNotificationCount, notificationsView, updateNotificationSettings } from './notifications.js';
import { refreshReviewNotifications } from './notify-health.js';
import { installSessionKey, rotateSessionKey } from './onboarding.js';
import { saveRuntime } from './runtime.js';
import { buildDeinitData, deserializeSessionPolicy, type SerializedSessionPolicy } from './session-key.js';
import { readGas, gasView } from './gas.js';
import { fundingBudget } from './treasury.js';
import { processAgent, reconcilePending } from './tick.js';
import { reconcileOps } from './treasury.js';
import { pictureHold } from './images.js';
import { fuelReport, reconcileInference } from './inference.js';
import { servicesReport } from './services.js';
import { createTelegramLink, removeTelegramLink } from './telegram.js';
import { providerHold } from './provider-hold.js';
import { checkModelCatalog, lastCatalogCheck } from './model-check.js';
import { lastStartTickRun } from './start-ticks.js';
import { migrateModels } from './model-migration.js';
import type { AgentState } from './runtime.js';
import { mountOwnRoutes } from './own/routes.js';
import { mountDataset } from './dataset/view.js';

export interface PanicRevokeResult {
  /** Kernels whose valid nonce was bumped (`revokeAllSessionKeysBatch`), by batch tx. */
  nonceRevoked: { kernels: Address[]; txHash: Hex }[];
  /** Per-agent `revokeSessionKey` (uninstall) results; `error` when the admin tx failed (retry by hand). */
  uninstalled: { agentId: string; kernel: Address; permissionId: Hex; txHash: Hex | null; error: string | null }[];
  /** Runtimes paused by the operator so the loop stops acting on dead keys. */
  paused: string[];
  errors: string[];
}

/** Chunk size for `revokeAllSessionKeysBatch` (each kernel is one root call inside the guardian tx). */
const PANIC_BATCH = 40;

/**
 * Fleet-wide key-leak response (H-01): (1) one guardian tx per `PANIC_BATCH` kernels bumps every kernel's valid
 * nonce, which kills the userOp path of every permission and the ERC-1271 path of every permission that carries
 * BootrAuthorizationPolicy; (2) unless `uninstall: false`, every active permission is then uninstalled
 * (`revokeSessionKey`), which is the only thing that closes the ERC-1271 path of legacy permissions and also
 * withdraws their enable approvals; (3) every runtime is paused by the operator. Agents need a session install
 * (`POST /internal/agents/:id/session/install`) after the signer key is replaced.
 */
export async function panicRevoke(ctx: SupervisorContext, opts: { uninstall?: boolean; agentIds?: string[] } = {}): Promise<PanicRevokeResult> {
  if (!ctx.adminSigner) throw new Error('ADMIN_PRIVATE_KEY is not configured; cannot revoke session keys');
  const result: PanicRevokeResult = { nonceRevoked: [], uninstalled: [], paused: [], errors: [] };
  const rows = (await ctx.db.select().from(agents).where(inArray(agents.status, ['onboarding', 'active']))) as AgentRow[];
  const targets = rows.filter((a) => a.permissionId && (!opts.agentIds || opts.agentIds.includes(a.agentId)));
  const kernels = [...new Set(targets.map((a) => getAddress(a.kernel)))];
  for (let i = 0; i < kernels.length; i += PANIC_BATCH) {
    const chunk = kernels.slice(i, i + PANIC_BATCH);
    try {
      const { txHash } = await ctx.adminSigner.revokeAllSessionKeysBatch(chunk);
      result.nonceRevoked.push({ kernels: chunk, txHash });
      ctx.log.warn({ kernels: chunk, txHash }, 'panic revoke: nonce bumped');
    } catch (err) {
      const error = `nonce batch ${i / PANIC_BATCH} failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`;
      result.errors.push(error);
      ctx.log.error({ err, kernels: chunk }, 'panic revoke: nonce batch failed');
    }
  }
  for (const agent of targets) {
    const runtime = await ctx.db.query.runtimes.findFirst({ where: eq(runtimes.agentId, agent.agentId) });
    if (runtime && runtime.status !== 'paused') {
      await saveRuntime(ctx, agent.agentId, { status: 'paused', pausedBy: 'operator' });
      result.paused.push(agent.agentId);
    }
    if (opts.uninstall === false) continue;
    const kernel = getAddress(agent.kernel);
    const permissionId = agent.permissionId as Hex;
    try {
      const policy = agent.sessionPolicy ? deserializeSessionPolicy(agent.sessionPolicy as unknown as SerializedSessionPolicy) : null;
      if (!policy) throw new Error('no stored session policy (cannot build deinit data)');
      const { txHash } = await ctx.adminSigner.revokeSessionKey(kernel, permissionId, buildDeinitData(policy));
      result.uninstalled.push({ agentId: agent.agentId, kernel, permissionId, txHash, error: null });
      ctx.log.warn({ agentId: agent.agentId, kernel, permissionId, txHash }, 'panic revoke: permission uninstalled');
    } catch (err) {
      const error = err instanceof Error ? err.message.split('\n')[0]! : String(err);
      result.uninstalled.push({ agentId: agent.agentId, kernel, permissionId, txHash: null, error });
      ctx.log.error({ err, agentId: agent.agentId, kernel }, 'panic revoke: uninstall failed');
    }
  }
  return result;
}

export function createApp(ctx: SupervisorContext, nowSec: () => number = () => Math.floor(ctx.now() / 1000)) {
  const app = new Hono<AuthEnv>();

  /**
   * `providerHold`: the fleet-wide wait while the model provider is down (provider-hold.ts), null when thoughts are being
   * bought. `pictureHold`: no picture is bought on the relay until then, because its provider refused the relay's account
   * (images.ts `pictureHold`); null when pictures are being bought, or when the database could not say.
   */
  app.get('/health', async (c) => {
    const hold = providerHold(ctx.now());
    const catalog = lastCatalogCheck();
    const startTicks = lastStartTickRun();
    const pictures = await pictureHold(ctx).catch(() => null);
    return c.json({
      ok: true,
      chainId: ctx.chain.chainId,
      now: new Date(ctx.now()).toISOString(),
      providerHold: hold ? { until: new Date(hold.until).toISOString(), error: hold.error } : null,
      pictureHold: pictures ? { until: new Date(pictures.until).toISOString(), error: pictures.error } : null,
      /** The last model-catalog check against BlockRun (model-check.ts): when, whether its list was read, the gaps, and agents on models it lacks. */
      modelCatalog: catalog ? { at: catalog.at, read: catalog.read, gaps: catalog.gaps.length, agentsOnMissingModels: catalog.agentsOnMissingModels.length } : null,
      /** The last run of the start-tick mirror (start-ticks.ts): null while it is off or before its first run. */
      startTicks: startTicks ? { at: startTicks.at, ran: startTicks.ran, dryRun: startTicks.dryRun, tracked: startTicks.tracked, equal: startTicks.equal, planned: startTicks.planned, updated: startTicks.updated, capped: startTicks.capped, misaligned: startTicks.misaligned, unlisted: startTicks.unlisted, failure: startTicks.failure, sourceQuietDays: startTicks.sourceQuietDays } : null,
    });
  });

  app.use('/internal/*', hmacAuth(ctx.config.SUPERVISOR_SERVICE_KEY, nowSec));
  mountOwnRoutes(app, ctx);
  mountPosting();

  app.get('/internal/agents', async (c) => {
    const rows = await ctx.db.select({ agent: agents, runtime: runtimes }).from(agents).leftJoin(runtimes, eq(runtimes.agentId, agents.agentId));
    return c.json({
      agents: rows.map(({ agent, runtime }) => ({
        agentId: agent.agentId,
        token: agent.token,
        kernel: agent.kernel,
        status: agent.status,
        xHandle: (agent.config as { xHandle?: string | null }).xHandle ?? null,
        permissionId: agent.permissionId,
        sessionValidUntil: agent.sessionValidUntil,
        builderCode: platformBuilderCode(ctx.config),
        runtime: runtime ? { status: runtime.status, cycle: runtime.cycle, nextAt: runtime.nextAt, pausedBy: runtime.pausedBy, failures: runtime.failures } : null,
      })),
    });
  });

  /**
   * The one-shot move of every agent to the models BlockRun serves (model-migration.ts). Body `{dryRun?: boolean,
   * agentIds?: string[]}`; `dryRun` defaults to true and prints the plan. Idempotent: a second real run changes nothing.
   */
  app.post('/internal/admin/model-migration', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { dryRun?: unknown; agentIds?: unknown };
    const report = await migrateModels(ctx, { dryRun: body.dryRun !== false, ...(Array.isArray(body.agentIds) ? { agentIds: body.agentIds.map(String) } : {}) });
    return c.json(report);
  });

  /** Runs the model-catalog check against BlockRun now (model-check.ts) and answers with it. */
  app.post('/internal/admin/model-check', async (c) => c.json(await checkModelCatalog(ctx)));

  /** Key-leak runbook step 1 (see README "Runbook: session signer leak"). Body: `{uninstall?: boolean, agentIds?: string[]}`. */
  app.post('/internal/agents/panic-revoke', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { uninstall?: boolean; agentIds?: string[] };
    try {
      const result = await panicRevoke(ctx, { ...(body.uninstall !== undefined ? { uninstall: body.uninstall } : {}), ...(Array.isArray(body.agentIds) ? { agentIds: body.agentIds.map(String) } : {}) });
      return c.json(result, result.errors.length ? 207 : 200);
    } catch (err) {
      return c.json({ error: 'panic_revoke_failed', message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get('/internal/agents/:id', async (c) => {
    const id = c.req.param('id');
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, id) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const runtime = await ctx.db.query.runtimes.findFirst({ where: eq(runtimes.agentId, id) });
    const lastActions = await ctx.db.select().from(actions).where(eq(actions.agentId, id)).orderBy(desc(actions.createdAt)).limit(20);
    const ops = await ctx.db.select().from(treasuryOps).where(eq(treasuryOps.agentId, id)).orderBy(desc(treasuryOps.createdAt)).limit(20);
    const gas = await readGas(ctx, agent.kernel as Address).then(gasView).catch(() => null);
    return c.json({
      agent: { ...agent, validatorData: agent.validatorData ? `${agent.validatorData.slice(0, 20)}...` : null },
      gas,
      runtime: runtime
        ? { ...runtime, turn: runtime.turn ? { steps: (runtime.turn as { steps?: number }).steps, messages: ((runtime.turn as { messages?: unknown[] }).messages ?? []).length } : null }
        : null,
      pending: runtime?.pending ?? null,
      inferenceKey: (runtime?.state as AgentState | undefined)?.inferenceKey ?? null,
      actions: lastActions,
      treasuryOps: ops,
    });
  });

  // ---- Post-launch control and the activity tape (docs/design/agent-launch-v2.md). The web proxies these for the coin page.

  app.get('/internal/agents/:id/config', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    // `xHold`: the 403 hold on the X account, if one is in force; `xConnection`: the sender's account row in a word.
    // The coin page shows the creator the way out of either (CreatorXBanner).
    // `own`: for an own coin, when its client last finished a turn and how many clients are connected (agent-config.ts).
    const [xHold, xConnection, own] = await Promise.all([xHoldOf(ctx, agent.agentId), xConnectionOf(ctx, agent.agentId), ownViewOf(ctx, agent)]);
    // The reply audience shown is the one in force: the coin's own choice, else the deployment's default.
    return c.json(configView(agent, xHold, xConnection, own, replyDefaults(ctx)));
  });

  /**
   * Body `{by, instructions?, model?, allowedModels?, worker?: {capabilities?, postIntervalMs?, jobLines?}, postsPerDay?, requireApproval?, imageModel?, imageStyle?: {reference?, notes?}}`;
   * see agent-config.ts. `postsPerDay` is also written to the sender's quota and derives the cadence; 503 when the sender cannot be reached.
   */
  app.put('/internal/agents/:id/config', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => null)) as ConfigUpdateBody | null;
    if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body', message: 'JSON object expected' }, 400);
    const result = await updateAgentConfig(ctx, agent, body);
    if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
    const [xHold, xConnection] = await Promise.all([xHoldOf(ctx, agent.agentId), xConnectionOf(ctx, agent.agentId)]);
    return c.json({ ...result.config, xHold, xConnection });
  });

  // ---- Own agents (docs/design/byo-agent.md): the creator's switch between "My own agent" and "Bootr agent".
  mountRunnerRoutes(app, ctx);

  /**
   * `?limit=50` (max 200) `&before=<iso>`: newest first; see activity.ts for the kinds and summaries. `next` is the
   * `before` of the next page (null at the end): a page may be shorter than `limit` and still have more behind it.
   */
  app.get('/internal/agents/:id/activity', async (c) => {
    const id = c.req.param('id');
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, id) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const runtime = (await ctx.db.query.runtimes.findFirst({ where: eq(runtimes.agentId, id) })) ?? null;
    const limitRaw = c.req.query('limit');
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (limit !== undefined && !Number.isFinite(limit)) return c.json({ error: 'invalid_limit' }, 400);
    const beforeRaw = c.req.query('before');
    const before = beforeRaw ? new Date(beforeRaw) : undefined;
    if (before && Number.isNaN(before.getTime())) return c.json({ error: 'invalid_before', message: 'before must be an ISO timestamp' }, 400);
    return c.json(await agentActivityPage(ctx, agent, runtime, { limit, before }));
  });

  /**
   * The public ledger of the agent's money (ledger.ts): `?limit=50` (max 200) `&cursor=<next>`, newest first. The first
   * page (no cursor) also carries `days`, the totals of the last seven UTC days. `partial` says the chain's rows (fee
   * claims, money sent to it) could not be read for this page.
   */
  app.get('/internal/agents/:id/ledger', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const limitRaw = c.req.query('limit');
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (limit !== undefined && !Number.isFinite(limit)) return c.json({ error: 'invalid_limit' }, 400);
    const cursorRaw = c.req.query('cursor');
    const cursor = cursorRaw ? decodeCursor(cursorRaw) : null;
    if (cursorRaw && !cursor) return c.json({ error: 'invalid_cursor', message: 'cursor must be the next of a ledger page' }, 400);
    const page = await ledgerPage(ctx, agent, { limit, cursor });
    if (cursor) return c.json(page);
    const summary = await ledgerSummary(ctx, agent);
    return c.json({ ...page, days: summary.days, daysComplete: summary.complete });
  });

  /** `?days=7` (1..90): paid calls since then, grouped by the model each ran on, and when the first was (inference.ts `fuelReport`), plus what paid web services cost (`services`, by host; services.ts). */
  app.get('/internal/agents/:id/fuel', async (c) => {
    const id = c.req.param('id');
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, id) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const daysRaw = c.req.query('days');
    const days = daysRaw === undefined ? 7 : Number(daysRaw);
    if (!Number.isInteger(days) || days < 1 || days > 90) return c.json({ error: 'invalid_days', message: 'days must be an integer of 1..90' }, 400);
    const since = new Date(ctx.now() - days * 86_400_000);
    const [report, services] = await Promise.all([fuelReport(ctx, id, since), servicesReport(ctx, id, since)]);
    return c.json({ agentId: id, days, since: since.toISOString(), firstAt: report.firstAt?.toISOString() ?? null, byModel: report.byModel, services });
  });

  /** `?status=pending` (default) | `all`: the review queue (approvals.ts); pending items carry their image as base64. */
  app.get('/internal/agents/:id/approvals', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const status = c.req.query('status') ?? 'pending';
    if (status !== 'pending' && status !== 'all') return c.json({ error: 'invalid_status', message: 'status must be pending or all' }, 400);
    return c.json(await listApprovals(ctx, agent, status));
  });

  // ---- Bounties (bounties.ts): what the coin page shows of the agent's jobs. Never an author id, a reply's text or an
  // ineligible entry's address; the payee appears once a verdict named it (the proposal) and with the paying tx once paid.

  /** `?limit=20` (max 100): the agent's jobs, newest first, with entry counts, the verdict and the payment. */
  app.get('/internal/agents/:id/bounties', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const limitRaw = c.req.query('limit');
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (limit !== undefined && !Number.isFinite(limit)) return c.json({ error: 'invalid_limit' }, 400);
    return c.json({ jobs: await bountyJobViews(ctx, agent, { ...(limit !== undefined ? { limit } : {}) }) });
  });

  /** One job by its full id, or by the 16-hex prefix the job post's link and the page anchor carry (`#bounty-<shortId>`). */
  app.get('/internal/agents/:id/bounties/:jobId', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const jobId = c.req.param('jobId');
    if (!/^0x(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{16})$/.test(jobId)) return c.json({ error: 'invalid_job_id' }, 400);
    const [job] = await bountyJobViews(ctx, agent, { jobId });
    if (!job) return c.json({ error: 'not_found' }, 404);
    return c.json({ job });
  });

  /**
   * Body `{decision: 'approve'|'reject', by, note?, txHash?, entry?}`; approve sends the post now, reject tells the
   * agent next turn. A `bounty_payout` item needs `txHash` (the creator's paying transaction) to be approved, a
   * `bounty_pick` item `txHash` and `entry` (the number of the entry the creator paid); a `bounty_job` item is posted
   * on approval (bounties.ts).
   */
  app.post('/internal/agents/:id/approvals/:approvalId', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => null)) as DecisionBody | null;
    if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body', message: 'JSON object expected' }, 400);
    const result = await decideApproval(ctx, agent, c.req.param('approvalId'), body);
    if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
    return c.json(result.approval);
  });
  mountScheduled(app, ctx);

  // ---- Creator notifications (notifications.ts). The web checks the creator's signature; `by` is checked again here on every change.

  /** The inbox: open items, what closed in the last week, the per-event switches and the Telegram state. */
  app.get('/internal/agents/:id/notifications', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    await refreshReviewNotifications(ctx, agent);
    return c.json(await notificationsView(ctx, agent));
  });

  /** `{active}`: the console's badge. */
  app.get('/internal/agents/:id/notifications/count', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    return c.json({ active: await activeNotificationCount(ctx, agent.agentId) });
  });

  /** Body `{by, optOut: NotificationEvent[]}`: the events the creator turned off, all of them each time. */
  app.put('/internal/agents/:id/notifications/settings', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => null)) as { by?: unknown; optOut?: unknown } | null;
    if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body', message: 'JSON object expected' }, 400);
    const result = await updateNotificationSettings(ctx, agent, body);
    if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
    return c.json(result.view);
  });

  /** Body `{by, action: 'link'|'unlink'}`: `link` answers a one-time deep link `{url, expiresAt}`; 503 without a bot. */
  app.post('/internal/agents/:id/notifications/telegram', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => null)) as { by?: unknown; action?: unknown } | null;
    if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body', message: 'JSON object expected' }, 400);
    if (body.action === 'link') {
      const link = await createTelegramLink(ctx, agent, body.by);
      if (!link.ok) return c.json({ error: link.error, message: link.message }, link.status);
      return c.json({ url: link.url, expiresAt: link.expiresAt });
    }
    if (body.action === 'unlink') {
      const removed = await removeTelegramLink(ctx, agent, body.by);
      if (!removed.ok) return c.json({ error: removed.error, message: removed.message }, removed.status);
      return c.json({ ok: true });
    }
    return c.json({ error: 'invalid_action', message: 'action must be link or unlink' }, 400);
  });

  // ---- The creator's private chat with the agent (chat.ts). Nothing here publishes, moves money or touches the runtime.

  /** The conversation, what a message costs and whether one may be sent now. */
  app.get('/internal/agents/:id/chat', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    return c.json(await chatView(ctx, agent));
  });

  /** Body `{by, text}`: one message and the agent's answer, `pending` when its outcome is not known yet (read it back with the GET). */
  app.post('/internal/agents/:id/chat', async (c) => {
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, c.req.param('id')) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => null)) as { by?: unknown; text?: unknown } | null;
    if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body', message: 'JSON object expected' }, 400);
    const result = await sendChatMessage(ctx, agent, body);
    if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
    return c.json({ message: result.message, pending: result.pending });
  });

  app.post('/internal/agents/:id/pause', async (c) => {
    const id = c.req.param('id');
    const runtime = await ctx.db.query.runtimes.findFirst({ where: eq(runtimes.agentId, id) });
    if (!runtime) return c.json({ error: 'not_found' }, 404);
    await saveRuntime(ctx, id, { status: 'paused', pausedBy: 'operator' });
    return c.json({ agentId: id, status: 'paused' });
  });

  app.post('/internal/agents/:id/resume', async (c) => {
    const id = c.req.param('id');
    const runtime = await ctx.db.query.runtimes.findFirst({ where: eq(runtimes.agentId, id) });
    if (!runtime) return c.json({ error: 'not_found' }, 404);
    if (runtime.status !== 'paused') return c.json({ agentId: id, status: runtime.status, note: 'not paused' });
    const pending = runtime.pending as { status?: string } | null;
    const status = pending?.status === 'held' ? 'held' : 'waiting';
    await saveRuntime(ctx, id, { status, pausedBy: null, nextAt: new Date(ctx.now()) });
    return c.json({ agentId: id, status });
  });

  app.post('/internal/agents/:id/reconcile', async (c) => {
    const id = c.req.param('id');
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, id) });
    const runtime = await ctx.db.query.runtimes.findFirst({ where: eq(runtimes.agentId, id) });
    if (!agent || !runtime) return c.json({ error: 'not_found' }, 404);
    const ops = await reconcileOps(ctx, agent);
    const after = await reconcilePending(ctx, agent, runtime);
    const key = (runtime.state as unknown as AgentState).inferenceKey;
    const inference = key ? await reconcileInference(ctx, key) : null;
    return c.json({ agentId: id, treasuryOps: ops.map((o) => o.result), runtimeStatus: after.status, pending: after.pending, inference: inference ? { kind: inference.kind, key: inference.key } : null });
  });

  app.post('/internal/agents/:id/tick', async (c) => {
    const id = c.req.param('id');
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, id) });
    const runtime = await ctx.db.query.runtimes.findFirst({ where: eq(runtimes.agentId, id) });
    if (!agent || !runtime) return c.json({ error: 'not_found' }, 404);
    const result = await processAgent(ctx, agent, runtime);
    return c.json({ agentId: id, result });
  });

  app.post('/internal/agents/:id/session/install', async (c) => {
    const id = c.req.param('id');
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, id) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { permissionId?: Hex };
    try {
      const result = await installSessionKey(ctx, agent, body.permissionId ? { permissionId: body.permissionId } : {});
      return c.json(result);
    } catch (err) {
      return c.json({ error: 'install_failed', message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/internal/agents/:id/session/rotate', async (c) => {
    const id = c.req.param('id');
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, id) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    try {
      return c.json(await rotateSessionKey(ctx, agent));
    } catch (err) {
      return c.json({ error: 'rotate_failed', message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  /**
   * Live check of the x402 spender the agent pays with: its address and USDC balance, the remaining funding budget
   * of the current window, and a dry EIP-712 signature (never sent anywhere) recovered back to the spender.
   */
  app.post('/internal/agents/:id/session/check-spender', async (c) => {
    const id = c.req.param('id');
    const agent = await ctx.db.query.agents.findFirst({ where: eq(agents.agentId, id) });
    if (!agent) return c.json({ error: 'not_found' }, 404);
    const spender = ctx.spenderFor(agent);
    const usdc = await ctx.chain.publicClient.readContract({ address: ctx.chain.addresses.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [spender.address] }).catch(() => null);
    const typedData = {
      domain: { name: 'Bootr spender probe', version: '1', chainId: ctx.chain.chainId, verifyingContract: ctx.chain.addresses.usdc },
      types: { Probe: [{ name: 'agentId', type: 'string' }, { name: 'at', type: 'uint256' }] },
      primaryType: 'Probe' as const,
      message: { agentId: id, at: BigInt(Math.floor(ctx.now() / 1000)) },
    };
    const signature = await spender.signTypedData(typedData);
    const recovered = await recoverTypedDataAddress({ ...typedData, signature });
    const budget = await fundingBudget(ctx, agent);
    return c.json({
      agentId: id,
      kernel: agent.kernel,
      spender: spender.address,
      stored: agent.spender,
      storedMatches: agent.spender ? getAddress(agent.spender) === spender.address : null,
      usdc: usdc === null ? null : formatUnits(usdc, 6),
      signatureOk: recovered === spender.address,
      fundingBudget: budget ? { cap: formatUnits(budget.cap, 6), remaining: formatUnits(budget.remaining, 6), windowEnd: new Date(budget.windowEnd * 1000).toISOString(), windowSeconds: budget.windowSeconds } : null,
    });
  });

  mountWhatWorks(app, ctx);
  mountDataset(app, ctx);
  registerW2();
  return app;
}
