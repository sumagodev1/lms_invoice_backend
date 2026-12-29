import { createApp } from './app';
import { env } from './config/env';
import { connect, describe } from './db/connect';
import { pending } from './db/migrate';
import { freeAbandonedLocks } from './jobs/locks';
import { startScheduler } from './jobs/scheduler';
import { logger } from './lib/logger';

/* Starts the API: connects, refuses to run with pending migrations, starts the scheduler, listens. */
async function main() {
  const db = await connect();
  logger.info(`Database: ${describe()}`);
  const waiting = await pending(db);
  if (waiting.length) {
    logger.error({ waiting }, 'Pending migrations: run `npm run db:migrate` first');
    process.exit(1);
  }
  const freed = await freeAbandonedLocks(db);
  if (freed.length) logger.warn({ jobs: freed }, 'Interrupted runs of an earlier process were closed');
  const stopJobs = env.JOBS_ENABLED ? startScheduler() : () => undefined;
  const server = createApp().listen(env.PORT, () => logger.info(`SARTHI Invoicing API on http://localhost:${env.PORT}/api/v1`));
  const stop = () => {
    stopJobs();
    server.close(() => void db.close().finally(() => process.exit(0)));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  logger.fatal({ err }, 'could not start');
  process.exit(1);
});
