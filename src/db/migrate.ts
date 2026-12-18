import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from './database';

/*
 * Migrations: the numbered .sql files of db/migrations, each run once, in order, in a transaction of its own. A file that has
 * been run must not be edited (its checksum is kept): add a new file instead. One runner at a time (advisory lock).
 */
const DIR = path.join(__dirname, 'migrations');
const LOCK = 8_204_117;

interface File {
  name: string;
  sql: string;
  checksum: string;
}

const files = (): File[] =>
  fs
    .readdirSync(DIR)
    .filter((f) => /^[0-9]{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((name) => {
      /* Line endings do not count: a checkout on Windows is the same migration. */
      const sql = fs.readFileSync(path.join(DIR, name), 'utf8').replace(/\r\n/g, '\n');
      return { name, sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') };
    });

async function applied(db: Database): Promise<Map<string, string>> {
  await db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, run_at timestamptz NOT NULL DEFAULT now())',
  );
  const { rows } = await db.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations');
  return new Map(rows.map((r) => [r.name, r.checksum]));
}

export async function pending(db: Database): Promise<string[]> {
  const done = await applied(db);
  return files()
    .filter((f) => !done.has(f.name))
    .map((f) => f.name);
}

/* Runs what is pending; returns the names. */
export async function migrate(db: Database): Promise<string[]> {
  const done = await applied(db);
  const ran: string[] = [];
  for (const f of files()) {
    const known = done.get(f.name);
    if (known) {
      if (known !== f.checksum) throw new Error(`Migration ${f.name} was changed after it was run. Add a new migration instead.`);
      continue;
    }
    try {
      await db.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
        const again = await tx.query('SELECT 1 FROM schema_migrations WHERE name = $1', [f.name]);
        if (again.rows.length) return;
        await tx.exec(f.sql);
        await tx.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [f.name, f.checksum]);
      });
    } catch (err) {
      throw new Error(`Migration ${f.name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    ran.push(f.name);
  }
  return ran;
}
