import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { pgDatabase, type Database } from '../../src/db/database';

/*
 * `npm run test:pg` only: the same tests on a PostgreSQL test database. Each test file gets a schema of its own in the database
 * that .env names (DB_ variables of the process win, as for the module itself), and drops exactly that schema when it ends; the tables the module itself uses there (schema public) are never
 * read or written. Refuses any database whose name does not end in _test, and any other computer than this one.
 */
export function testDatabase() {
  const file = path.resolve(__dirname, '..', '..', '.env');
  const e: Record<string, string | undefined> = { ...(fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file)) : {}), ...process.env };
  const o = { host: e.DB_HOST ?? '', port: Number(e.DB_PORT || 5432), user: e.DB_USER ?? '', password: e.DB_PASSWORD ?? '', database: e.DB_NAME ?? '', ssl: false, max: 10 };
  assertTestDatabase(o.host, o.database);
  if (!o.user || !o.password) throw new Error('Fill in DB_USER and DB_PASSWORD in .env first (npm run env:fill).');
  return o;
}
export function assertTestDatabase(host: string, database: string): void {
  if (!['localhost', '127.0.0.1', '::1'].includes(host) || !/^[a-z0-9_]+_test$/.test(database))
    throw new Error(`Refused: ${database || '(no database)'} on ${host || '(no host)'} is not a test database on this computer.`);
}

const opened: { schema: string; db: Database }[] = [];

export async function postgresSchema(): Promise<Database> {
  const o = testDatabase();
  const schema = `test_${randomBytes(6).toString('hex')}`;
  /* pg takes connection options from PGOPTIONS: every connection of this pool sees only this schema. */
  process.env.PGOPTIONS = `-c search_path=${schema}`;
  const db = pgDatabase(o);
  await db.exec(`CREATE SCHEMA ${schema}`);
  opened.push({ schema, db });
  return db;
}

export async function dropSchemas(): Promise<void> {
  for (const { schema, db } of opened.splice(0)) {
    await db.exec(`DROP SCHEMA ${schema} CASCADE`);
    await db.close();
  }
}
