/**
 * Ponder config for the local rehearsal (scripts/local-fork/README.md): the real config, unchanged, with one thing
 * replaced: the database. The rehearsal indexes a local fork whose blocks exist nowhere else, so its index must never
 * share a store with anything: it goes to a throwaway PGlite directory named by `LOCAL_FORK_PGLITE_DIR`, and
 * `INDEXER_DATABASE_URL` is not read here at all. `database` is not part of Ponder's build id, so the indexing code that
 * runs is exactly production's.
 *
 *   ponder dev --config scripts/local-fork.ponder.config.ts
 */
import config from '../ponder.config';

const directory = (process.env.LOCAL_FORK_PGLITE_DIR ?? '').trim();
if (!directory) throw new Error('[local-fork] LOCAL_FORK_PGLITE_DIR is not set: the rehearsal needs its own throwaway PGlite directory');
if ((process.env.INDEXER_DATABASE_URL ?? '').trim()) throw new Error('[local-fork] INDEXER_DATABASE_URL is set: unset it, the rehearsal never writes to a Postgres');
for (const url of (process.env.BASE_RPC_URL ?? '').split(',')) {
  const host = (() => {
    try {
      return new URL(url.trim()).hostname;
    } catch {
      return '';
    }
  })();
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error('[local-fork] BASE_RPC_URL is not a local node: the rehearsal indexes http://127.0.0.1 only');
}

export default { ...config, database: { kind: 'pglite' as const, directory } };
