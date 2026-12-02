/**
 * The start-tick mirror against the local fork (scripts/local-fork/README.md at the repository root): the
 * supervisor's own job code (`src/start-ticks.ts`, `src/admin-signer.ts`), first as a dry run, then sending with a
 * test key that the fork's factory has as its price updater.
 *
 *   LOCAL_FORK_RPC_URL=http://127.0.0.1:18545 LOCAL_FORK_DIR=<dir> tsx scripts/local-fork/mirror.ts
 *
 * What it does on the fork: as the factory's owner (the admin wallet, impersonated on the local node) it moves four
 * pairs away from the source factory's start ticks by less than the job's cap and one pair by more, and names a test
 * account price updater. A dry run must plan the four and send nothing; a real run must set the four back and leave
 * the fifth alone; a second real run must find nothing to do. At the end the owner puts the fifth pair back and makes
 * the admin wallet price updater again, so the fork is left as the deploy script left it.
 *
 * The job's database is an in-memory PGlite with the supervisor's own migrations. Nothing else of the supervisor runs.
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { LAUNCH_PAIRS } from '@bootr/shared/launch-pairs';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import pino from 'pino';
import { toHex, type Address, type Hex } from 'viem';
import { launchFactoryAbi } from '../../src/abi.js';
import { createLocalAdminSigner, type AdminSigner } from '../../src/admin-signer.js';
import type { ChainContext } from '../../src/chain.js';
import { loadConfig } from '../../src/config.js';
import type { SupervisorContext } from '../../src/context.js';
import { MIGRATIONS_SCHEMA, MIGRATIONS_TABLE, type Db } from '../../src/db/client.js';
import * as schema from '../../src/db/schema.js';
import { mirrorStartTicks, readStartTicks, type StartTickReport } from '../../src/start-ticks.js';
import { abis, check, checks, clients, deployment, failures, impersonating, read, same, send, stateDir, testAccount, ROLES, who, writeJson } from './lib.js';

/** The listed pairs the fork's owner moves: the offset from the source's start tick, in ticks (the grid is 200). */
const DRIFT: { symbol: string; offset: number }[] = [
  { symbol: 'cbDOGE', offset: 200 },
  { symbol: 'cbXRP', offset: -1000 },
  { symbol: 'cbLTC', offset: -2800 },
  { symbol: 'VVV', offset: 3000 },
  // further than one update may move a pair (START_TICK_MIRROR_MAX_MOVE_TICKS = 3000)
  { symbol: 'cbADA', offset: 3200 },
];

const privateKeyOf = (index: number): Hex => toHex(testAccount(index).getHdKey().privateKey!);

async function main() {
  const c = clients();
  const d = deployment();
  const updater = who('priceUpdater');
  const tokens = LAUNCH_PAIRS.map((p) => p.address);
  const pairOf = (symbol: string) => {
    const pair = LAUNCH_PAIRS.find((p) => p.symbol === symbol);
    if (!pair) throw new Error(`${symbol} is not in the pair list`);
    return pair.address;
  };

  // The supervisor's config with the job's settings; every other required field is a placeholder that nothing here
  // reads, and the keys are the local node's test accounts.
  const env = (dryRun: boolean) =>
    loadConfig({
      DATABASE_URL: 'postgres://unused',
      CHAIN_ID: '8453',
      BASE_RPC_URL: c.url,
      BUNDLER_URL: 'http://127.0.0.1:1',
      SESSION_SIGNER_PRIVATE_KEY: privateKeyOf(ROLES.deployer),
      SPENDER_MASTER_KEY: privateKeyOf(ROLES.stranger),
      ADMIN_PRIVATE_KEY: privateKeyOf(ROLES.priceUpdater),
      BOOTR_LAUNCHER_ADDRESS: d.coinLauncher,
      BOOTR_GUARDIAN_ADDRESS: d.coinLauncher,
      SENDER_URL: 'http://127.0.0.1:1',
      SENDER_SERVICE_KEY: 'local-fork-placeholder-key-0000000000',
      SUPERVISOR_SERVICE_KEY: 'local-fork-placeholder-key-0000000001',
      INDEXER_SERVICE_KEY: 'local-fork-placeholder-key-0000000002',
      INFERENCE_PROVIDER_URL: 'http://127.0.0.1:1',
      INFERENCE_PAYTO_ADDRESS: d.coinLauncher,
      INDEXER_URL: 'http://127.0.0.1:1',
      BOOTR_LAUNCH_FACTORY_ADDRESS: d.factory,
      START_TICK_MIRROR_SOURCE_FACTORY_ADDRESS: d.sourceFactory,
      START_TICK_MIRROR_DRY_RUN: dryRun ? 'true' : 'false',
    });

  const pglite = new PGlite();
  const db = drizzle(pglite, { schema }) as unknown as Db;
  await migrate(db as never, { migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)), migrationsTable: MIGRATIONS_TABLE, migrationsSchema: MIGRATIONS_SCHEMA });

  const lines: Record<string, unknown>[] = [];
  const log = pino({ level: 'info' }, { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) });
  const chain = { chain: c.chain, chainId: 8453, publicClient: c.pub } as unknown as ChainContext;
  const signer: AdminSigner = createLocalAdminSigner({ privateKey: privateKeyOf(ROLES.priceUpdater), chain: c.chain, rpcUrl: c.url, guardian: d.coinLauncher, publicClient: c.pub as never, launchFactory: d.factory });
  const run = (dryRun: boolean): Promise<StartTickReport> =>
    mirrorStartTicks({ config: env(dryRun), chain, db, now: () => Date.now(), log, adminSigner: dryRun ? null : signer } as unknown as SupervisorContext, tokens);
  const readings = async () => new Map((await readStartTicks({ chain }, d.factory, d.sourceFactory, tokens)).pairs.map((p) => [p.token.toLowerCase(), p]));
  const differing = (m: Awaited<ReturnType<typeof readings>>) => [...m.values()].filter((p) => p.ours.registered && p.source.registered && p.ours.tick !== p.source.tick).length;

  // ---- as deployed: every pair at the source's start tick
  const start = await readings();
  const first = await run(true);
  check('start-tick mirror: as deployed, nothing to do', first.ran && first.tracked === tokens.length && first.equal === tokens.length && first.planned === 0, `${first.tracked} pairs read from both factories, ${first.equal} equal, ${first.planned} planned (dry run)`);

  // ---- the owner moves five pairs and names the test account price updater
  const moves = DRIFT.map((x) => {
    const token = pairOf(x.symbol);
    const now = start.get(token.toLowerCase())!;
    return { ...x, token, source: now.source.tick, drifted: now.source.tick + x.offset, revision: now.ours.revision };
  }).sort((a, b) => (BigInt(a.token) < BigInt(b.token) ? -1 : 1));
  await c.test.setBalance({ address: d.admin, value: (await c.pub.getBalance({ address: d.admin })) + 10n ** 16n });
  await impersonating(c, d.admin, async () => {
    await send(c, d.admin, { address: d.factory, abi: launchFactoryAbi, functionName: 'batchSetQuoteStartTicks', args: [moves.map((m) => ({ quoteToken: m.token, newStartTickToken0Frame: m.drifted, expectedRevision: m.revision }))] });
    await send(c, d.admin, { address: d.factory, abi: abis.factory, functionName: 'setPriceUpdater', args: [updater.address] });
  });
  const drifted = await readings();
  check('start-tick mirror: five pairs moved by the owner on the fork', differing(drifted) === 5 && same(await read<Address>(c, { address: d.factory, abi: launchFactoryAbi, functionName: 'priceUpdater' }), updater.address), `${moves.map((m) => `${m.symbol} ${m.offset > 0 ? '+' : ''}${m.offset}`).join(', ')} ticks; price updater is test account ${ROLES.priceUpdater}`);

  // ---- dry run: plans the four, sends nothing
  const dry = await run(true);
  const afterDry = await readings();
  check('start-tick mirror: dry run plans and sends nothing', dry.ran && dry.dryRun && dry.planned === 4 && dry.capped === 1 && dry.updated === 0 && dry.batches.length === 1 && dry.batches[0]!.txHash === undefined && differing(afterDry) === 5, `planned ${dry.planned}, over the cap ${dry.capped}, sent ${dry.updated}; the factory still differs on 5 pairs`);

  // ---- real run with the test key: the four are set back, the fifth is left alone
  const real = await run(false);
  const afterReal = await readings();
  const tx = real.batches[0]?.txHash;
  const receipt = tx ? await c.pub.getTransactionReceipt({ hash: tx }) : null;
  const within = moves.filter((m) => Math.abs(m.offset) <= 3000);
  const over = moves.find((m) => Math.abs(m.offset) > 3000)!;
  const back = within.every((m) => {
    const p = afterReal.get(m.token.toLowerCase())!;
    return p.ours.tick === m.source && p.ours.revision === m.revision + 2n;
  });
  const left = afterReal.get(over.token.toLowerCase())!;
  check(
    'start-tick mirror: a real run sets the drifted pairs back',
    real.ran && !real.dryRun && real.planned === 4 && real.updated === 4 && real.failure === null && back && !!receipt && receipt.status === 'success' && same(receipt.from, updater.address),
    `4 pairs back at the source's start ticks in one batchSetQuoteStartTicks from the price updater, gas ${receipt?.gasUsed ?? 'n/a'}`,
  );
  check('start-tick mirror: the pair over the cap is left alone', real.capped === 1 && left.ours.tick === over.drifted && left.ours.revision === over.revision + 1n, `${over.symbol} stays ${over.offset} ticks away from the source's start tick (one update may move a pair 3000 ticks)`);
  const told = lines.filter((l) => l.level === 50 && String(l.msg).includes('left alone'));
  check('start-tick mirror: the owner is told about the skipped pair', told.length === 1, `${told.length} error line in the job's log: pairs were left alone because the source factory's start tick is further away than one update may move a pair`);

  // ---- a second real run has nothing to send
  const second = await run(false);
  check('start-tick mirror: a second run has nothing to do', second.ran && second.planned === 0 && second.updated === 0 && second.capped === 1 && second.equal === tokens.length - 1, `${second.equal} of ${second.tracked} equal, planned ${second.planned}`);

  // ---- leave the fork as the deploy left it
  await impersonating(c, d.admin, async () => {
    await send(c, d.admin, { address: d.factory, abi: launchFactoryAbi, functionName: 'batchSetQuoteStartTicks', args: [[{ quoteToken: over.token, newStartTickToken0Frame: over.source, expectedRevision: left.ours.revision }]] });
    await send(c, d.admin, { address: d.factory, abi: abis.factory, functionName: 'setPriceUpdater', args: [d.admin] });
  });
  const end = await readings();
  check('start-tick mirror: the fork is left as deployed', differing(end) === 0 && same(await read<Address>(c, { address: d.factory, abi: launchFactoryAbi, functionName: 'priceUpdater' }), d.admin), 'every pair at the source\'s start tick again, the admin wallet is price updater again');

  await pglite.close();
  writeJson(join(stateDir(), 'mirror-checks.json'), checks());
  writeJson(join(stateDir(), 'mirror.json'), { dryRun: dry, real, second, moves });
  console.log(`${checks().length} checks, ${failures()} failed`);
  if (failures() > 0) process.exit(1);
}

main().catch((err) => {
  console.error(`mirror stopped: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
