/**
 * A real Postgres (PGlite, in memory) holding the tables of coins without an agent, built from ponder.schema.ts itself,
 * for the route tests: the routes' SQL then runs as it does in production. PGlite and drizzle are Ponder's own copies
 * (the schema's tables belong to that drizzle), found through Ponder's module path. Local and thrown away with the test.
 */
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as schema from '../ponder.schema';
import { COIN_TABLES } from './fake-ponder';

/** Resolves a module as Ponder itself does: from the real directory of the installed package. */
const fromPonder = createRequire(join(realpathSync(fileURLToPath(new URL('../node_modules/ponder', import.meta.url))), 'package.json'));

type Column = { name: string; primary: boolean; notNull: boolean; getSQLType(): string };

export async function coinDb() {
  const { PGlite } = (await import(fromPonder.resolve('@electric-sql/pglite'))) as { PGlite: new () => { exec(sql: string): Promise<unknown>; close(): Promise<void> } };
  const { drizzle } = (await import(fromPonder.resolve('drizzle-orm/pglite'))) as { drizzle: (client: unknown, config: { schema: typeof schema }) => unknown };
  const { getTableConfig } = (await import(fromPonder.resolve('drizzle-orm/pg-core'))) as { getTableConfig: (table: unknown) => { name: string; columns: Column[] } };
  const pg = new PGlite();
  for (const name of COIN_TABLES) {
    const { name: table, columns } = getTableConfig(schema[name]);
    const cols = columns.map((c) => `"${c.name}" ${c.getSQLType()}${c.primary ? ' primary key' : ''}${c.notNull ? ' not null' : ''}`);
    await pg.exec(`create table "${table}" (${cols.join(', ')})`);
  }
  return { db: drizzle(pg, { schema }) as never, close: () => pg.close() };
}
