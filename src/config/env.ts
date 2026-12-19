import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

/* The project folder (src/config or dist/config is two levels below it). */
export const projectRoot = path.resolve(__dirname, '..', '..');

const NODE_ENV = process.env.NODE_ENV ?? 'development';
/* .env for everything but tests; tests set their variables in vitest.config.ts. Variables already set in the process win. */
if (NODE_ENV !== 'test') dotenv.config({ path: path.join(projectRoot, '.env') });

/* An empty value (`DB_HOST=`) counts as not set. */
const blank = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema);
const flag = (fallback: boolean) =>
  z.preprocess((v) => (v === undefined || v === '' ? fallback : v === true || v === 'true' || v === '1'), z.boolean());
const key32 = (name: string) =>
  z.string().refine((v) => Buffer.from(v, 'base64').length === 32, `${name} must be 32 random bytes, base64-encoded`);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5201),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /* Origins of the panel, comma-separated. */
  CORS_ORIGINS: z.string().default('http://localhost:5276'),
  TRUST_PROXY: z.coerce.number().int().min(0).default(1),
  APP_TIMEZONE: z.string().default('Asia/Kolkata'),
  API_DOCS: blank(z.enum(['true', 'false']).optional()),

  /*
   * pg = PostgreSQL (production); pglite = PostgreSQL in the process (tests, and a local run without a server).
   * PGLITE_DIR empty = in memory (gone when the process stops).
   */
  DB_DRIVER: z.enum(['pg', 'pglite']).default('pg'),
  PGLITE_DIR: blank(z.string().optional()),
  DB_HOST: blank(z.string().optional()),
  DB_PORT: z.coerce.number().int().positive().default(5432),
  DB_USER: blank(z.string().optional()),
  DB_PASSWORD: blank(z.string().optional()),
  DB_NAME: blank(z.string().optional()),
  DB_SSL: flag(false),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),

  /* Signs the sessions. */
  SESSION_SECRET: z.string().min(48, 'SESSION_SECRET must be at least 48 characters'),
  SESSION_HOURS: z.coerce.number().positive().default(12),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
  /* Encrypts the third-party API credentials. Must never change once credentials are stored. */
  SECRETS_KEY: key32('SECRETS_KEY'),

  RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60 * 1000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(1200),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),

  /* Uploaded evidence and generated PDFs. */
  STORAGE_DIR: z.string().min(1).default('storage'),
  UPLOAD_MAX_MB: z.coerce.number().positive().max(50).default(10),

  /* The scheduler (API sync, milestone refresh). Off in tests: jobs are run directly. */
  JOBS_ENABLED: flag(true),
  JOBS_TICK_SECONDS: z.coerce.number().int().min(10).default(60),

  /*
   * The mail server that sends automatic invoices. SMTP_HOST and SMTP_FROM empty = no mail is sent (invoices wait to be mailed).
   * SMTP_SECURE: true for TLS from the start (port 465); otherwise STARTTLS, which a password requires.
   */
  SMTP_HOST: blank(z.string().optional()),
  SMTP_PORT: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().positive().default(587)),
  SMTP_SECURE: flag(false),
  SMTP_USER: blank(z.string().optional()),
  SMTP_PASS: blank(z.string().optional()),
  /* Such as: Accounts <accounts@example.com> */
  SMTP_FROM: blank(z.string().optional()),

  /* The first Super Admin, created by `npm run admin:create` (never overwritten). */
  ADMIN_NAME: blank(z.string().optional()),
  ADMIN_EMAIL: blank(z.string().email().optional()),
  ADMIN_PASSWORD: blank(z.string().min(10).optional()),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}
const raw = parsed.data;
if (raw.DB_DRIVER === 'pg' && !(raw.DB_HOST && raw.DB_USER && raw.DB_PASSWORD && raw.DB_NAME)) {
  console.error('DB_DRIVER=pg needs DB_HOST, DB_USER, DB_PASSWORD and DB_NAME.');
  process.exit(1);
}

export const env = {
  ...raw,
  corsOrigins: raw.CORS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  isProduction: raw.NODE_ENV === 'production',
  isTest: raw.NODE_ENV === 'test',
  storageDir: path.resolve(projectRoot, raw.STORAGE_DIR),
};
