import path from 'node:path';
import { env, projectRoot } from '../config/env';
import { pgDatabase, pgliteDatabase, useDatabase, type Database } from './database';

/* The database the environment names (DB_DRIVER), made current for the app. */
export async function connect(): Promise<Database> {
  const db =
    env.DB_DRIVER === 'pglite'
      ? await pgliteDatabase(env.PGLITE_DIR ? path.resolve(projectRoot, env.PGLITE_DIR) : undefined)
      : pgDatabase({
          host: env.DB_HOST!,
          port: env.DB_PORT,
          user: env.DB_USER!,
          password: env.DB_PASSWORD!,
          database: env.DB_NAME!,
          ssl: env.DB_SSL,
          max: env.DB_POOL_MAX,
        });
  useDatabase(db);
  return db;
}

/* Says which database a command uses, without the password. */
export const describe = (): string =>
  env.DB_DRIVER === 'pglite'
    ? `PGlite ${env.PGLITE_DIR ? `at ${path.resolve(projectRoot, env.PGLITE_DIR)}` : '(in memory)'}`
    : `PostgreSQL ${env.DB_NAME} on ${env.DB_HOST}:${env.DB_PORT} as ${env.DB_USER}`;
