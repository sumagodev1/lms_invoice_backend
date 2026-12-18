import { PGlite, types as pgliteTypes } from '@electric-sql/pglite';
import { Pool, types } from 'pg';
import { logger } from '../lib/logger';

/*
 * The database: PostgreSQL through `pg` (production), or PGlite, PostgreSQL in the process (tests, local run). Both answer the
 * same SQL with the same value types: numeric as text (money is never a float), date as the text YYYY-MM-DD (never shifted by a
 * time zone), bigint as a number, timestamptz as a Date, json as objects.
 *
 * Parameters only through $1, $2, … ; jsonb values are passed as JSON text (JSON.stringify) and cast with ::jsonb.
 */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
  /* Several statements without parameters (migrations). */
  exec(sql: string): Promise<void>;
}

export interface Database extends Db {
  readonly driver: 'pg' | 'pglite';
  /* Runs `work` in one transaction: committed when it returns, rolled back when it throws. */
  transaction<T>(work: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

types.setTypeParser(types.builtins.INT8, (v) => Number(v));
types.setTypeParser(types.builtins.DATE, (v) => v);

export interface PgOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl: boolean;
  max: number;
}

export function pgDatabase(o: PgOptions): Database {
  const pool = new Pool({
    host: o.host,
    port: o.port,
    user: o.user,
    password: o.password,
    database: o.database,
    max: o.max,
    ssl: o.ssl ? { rejectUnauthorized: true } : undefined,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 30_000,
    application_name: 'sarthi-invoicing',
  });
  /* An idle connection that breaks (a database restart, a network cut) is dropped and replaced; unheard, it would stop the process. */
  pool.on('error', (err) => logger.error({ err }, 'idle database connection lost'));
  const wrap = (q: { query: Pool['query'] }): Db => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await q.query(sql, params);
      return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
    },
    async exec(sql: string) {
      await q.query(sql);
    },
  });
  const base = wrap(pool);
  return {
    driver: 'pg',
    ...base,
    async transaction<T>(work: (tx: Db) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await work(wrap(client as unknown as Pool));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/* Given on every query too: queries inside PGlite's transaction() do not use the parsers given to create(). */
const LITE_PARSERS = {
  [pgliteTypes.NUMERIC]: (v: string) => v,
  [pgliteTypes.DATE]: (v: string) => v,
  [pgliteTypes.INT8]: (v: string) => Number(v),
};

export async function pgliteDatabase(dataDir?: string): Promise<Database> {
  const lite = await PGlite.create(dataDir, { parsers: LITE_PARSERS });
  type Q = { query: PGlite['query']; exec: PGlite['exec'] };
  const wrap = (q: Q): Db => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await q.query<T>(sql, params, { parsers: LITE_PARSERS });
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    },
    async exec(sql: string) {
      await q.exec(sql);
    },
  });
  return {
    driver: 'pglite',
    ...wrap(lite),
    /* PGlite has one connection: its own transaction() holds it, so other queries wait until the transaction ends. */
    transaction: <T>(work: (tx: Db) => Promise<T>) => lite.transaction((tx) => work(wrap(tx as unknown as Q))),
    close: () => lite.close(),
  };
}

let current: Database | null = null;

/* Sets the database the app uses (server start, each test file). */
export function useDatabase(db: Database): void {
  current = db;
}

export function database(): Database {
  if (!current) throw new Error('The database is not connected');
  return current;
}

export async function rows<T>(sql: string, params: unknown[] = [], db: Db = database()): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}

export async function one<T>(sql: string, params: unknown[] = [], db: Db = database()): Promise<T | null> {
  return (await rows<T>(sql, params, db))[0] ?? null;
}

export function transaction<T>(work: (tx: Db) => Promise<T>): Promise<T> {
  return database().transaction(work);
}

/* jsonb parameter. */
export const json = (value: unknown): string => JSON.stringify(value ?? null);
