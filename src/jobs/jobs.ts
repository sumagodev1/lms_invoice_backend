import { database, json, one, rows } from '../db/database';
import { initializeFinancialWorkflow, refreshBatch } from '../domain/milestones/engine';
import { today } from '../lib/dates';
import { logger } from '../lib/logger';
import { syncDueConfigurations } from '../modules/integrations/sync';
import { withJobLock } from './locks';

/*
 * The scheduled jobs. Each run is recorded in job_runs and holds the job's lock, so two processes never run the same job at
 * once. Every job is safe to run again at any time.
 */
export interface JobDefinition {
  key: string;
  label: string;
  /* How often the scheduler runs it. */
  everyMinutes: number;
  /* Longest expected run; the lock frees itself after it. */
  maxSeconds: number;
  run: () => Promise<Record<string, unknown>>;
}

/*
 * Milestones move into Upcoming / Due / Overdue by the date alone (PRD §19), so every approved batch is refreshed. An approved
 * batch whose configurations were missing at approval gets its financial workflow as soon as they exist.
 */
async function milestoneRefresh() {
  const db = database();
  const when = today();
  const waiting = await rows<{ id: string }>(
    `SELECT b.id FROM batches b WHERE b.status = 'APPROVED' AND b.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM batch_financial_snapshots s WHERE s.batch_id = b.id)`,
  );
  let initialized = 0;
  for (const { id } of waiting) {
    const r = await db.transaction((tx) => initializeFinancialWorkflow(tx, id, null));
    if (r.initialized) initialized += 1;
  }
  const batches = await rows<{ id: string }>(
    `SELECT DISTINCT m.batch_id AS id FROM batch_milestones m JOIN batches b ON b.id = m.batch_id WHERE b.deleted_at IS NULL`,
  );
  let changed = 0;
  let failed = 0;
  for (const { id } of batches) {
    try {
      changed += await db.transaction((tx) => refreshBatch(tx, id, when));
    } catch (err) {
      failed += 1;
      logger.error({ err, batch: id }, 'milestone refresh failed for a batch');
    }
  }
  return { date: when, batches: batches.length, milestones_changed: changed, initialized, still_waiting: waiting.length - initialized, failed };
}

export const JOBS: JobDefinition[] = [
  { key: 'milestone-refresh', label: 'Refresh milestone status', everyMinutes: 60, maxSeconds: 1800, run: milestoneRefresh },
  { key: 'api-sync', label: 'Third-party API synchronization (configurations that are due)', everyMinutes: 1, maxSeconds: 3600, run: syncDueConfigurations as () => Promise<Record<string, unknown>> },
];

export const jobOf = (key: string) => JOBS.find((j) => j.key === key);

/* Runs a job now, recorded in job_runs. `ran: false` when another run of it holds the lock. */
export async function runJob(job: JobDefinition): Promise<{ ran: boolean; run_id?: number; status?: string; summary?: unknown; error?: string }> {
  const db = database();
  const r = await withJobLock(db, job.key, job.maxSeconds, async () => {
    const started = (await one<{ id: number }>('INSERT INTO job_runs (job) VALUES ($1) RETURNING id', [job.key], db))!;
    try {
      const summary = await job.run();
      await db.query("UPDATE job_runs SET status = 'SUCCESS', finished_at = now(), summary = $2::jsonb WHERE id = $1", [started.id, json(summary)]);
      return { run_id: started.id, status: 'SUCCESS', summary };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err, job: job.key }, 'job failed');
      await db.query("UPDATE job_runs SET status = 'FAILED', finished_at = now(), error = $2 WHERE id = $1", [started.id, message.slice(0, 2000)]);
      return { run_id: started.id, status: 'FAILED', error: message };
    }
  });
  return r.ran ? { ran: true, ...r.result } : { ran: false };
}
