import { database, json, one, rows } from '../db/database';
import { refreshBatch } from '../domain/milestones/engine';
import { today } from '../lib/dates';
import { logger } from '../lib/logger';
import { issueAutomaticInvoices, remind, sendInvoiceMails } from '../modules/automation/automation';
import { advanceBatches } from '../modules/batches/start';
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
  /* The runs of these jobs, and of syncs that changed nothing, are a technical log with a row every minute: three months are kept. */
  await db.query("DELETE FROM job_runs WHERE started_at < now() - interval '90 days'");
  await db.query("DELETE FROM api_sync_logs WHERE started_at < now() - interval '90 days' AND created = 0 AND updated = 0 AND conflicts = 0");
  const { annexures_filled, started, waiting } = await advanceBatches(null);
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
  return { date: when, batches: batches.length, milestones_changed: changed, initialized: started, still_waiting: waiting, annexures_filled, failed };
}

export const JOBS: JobDefinition[] = [
  { key: 'milestone-refresh', label: 'Refresh milestone status', everyMinutes: 60, maxSeconds: 1800, run: milestoneRefresh },
  { key: 'api-sync', label: 'Third-party API synchronization (configurations that are due)', everyMinutes: 1, maxSeconds: 3600, run: syncDueConfigurations as () => Promise<Record<string, unknown>> },
  { key: 'auto-invoice', label: 'Issue invoices automatically (Annexures with this switched on)', everyMinutes: 1, maxSeconds: 1800, run: issueAutomaticInvoices },
  { key: 'invoice-mail', label: 'Mail the invoices that are waiting', everyMinutes: 1, maxSeconds: 1800, run: sendInvoiceMails },
  { key: 'reminders', label: 'Reminders of what comes up, is due or overdue', everyMinutes: 60, maxSeconds: 600, run: remind },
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
