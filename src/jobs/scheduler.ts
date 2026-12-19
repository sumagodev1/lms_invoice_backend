import { env } from '../config/env';
import { one } from '../db/database';
import { logger } from '../lib/logger';
import { JOBS, runJob } from './jobs';

/*
 * A small in-process scheduler: every JOBS_TICK_SECONDS it runs each job whose interval has passed since its last run (read
 * from job_runs, so a restart does not run everything again). Ten seconds of grace: a run starts a little after its tick, and the
 * next tick would otherwise often come just too early. Only the milestones are refreshed at every start, as a new version may decide
 * otherwise what can be invoiced. Several processes may run it: the job locks keep one run at a time.
 */
export function startScheduler(): () => void {
  let busy = false;
  let fresh = true;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const job of JOBS) {
        const last = await one<{ due: boolean }>(
          `SELECT (max(started_at) IS NULL OR max(started_at) <= now() - make_interval(mins => $2) + interval '10 seconds') AS due FROM job_runs WHERE job = $1`,
          [job.key, job.everyMinutes],
        );
        if (last?.due || (fresh && job.key === 'milestone-refresh')) await runJob(job);
      }
      fresh = false;
    } catch (err) {
      logger.error({ err }, 'scheduler tick failed');
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), env.JOBS_TICK_SECONDS * 1000);
  timer.unref();
  void tick();
  logger.info(`Scheduler started (every ${env.JOBS_TICK_SECONDS} s)`);
  return () => clearInterval(timer);
}
