import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { one, rows, type Db } from '../db/database';

/*
 * One run of a job at a time, across processes: a run takes the job's row in job_locks until `locked_until` and frees it when
 * it ends. A run that was cut off is freed at the next start on the same computer, else when `locked_until` passes.
 */
const OWNER = `${os.hostname()}:${process.pid}`;

export async function withJobLock<T>(db: Db, job: string, seconds: number, work: () => Promise<T>): Promise<{ ran: true; result: T } | { ran: false }> {
  const token = `${OWNER}:${randomUUID()}`;
  const got = await one(
    `INSERT INTO job_locks (job, locked_until, locked_by) VALUES ($1, now() + make_interval(secs => $2), $3)
     ON CONFLICT (job) DO UPDATE SET locked_until = EXCLUDED.locked_until, locked_by = EXCLUDED.locked_by
       WHERE job_locks.locked_until IS NULL OR job_locks.locked_until < now()
     RETURNING job`,
    [job, seconds, token],
    db,
  );
  if (!got) return { ran: false };
  try {
    return { ran: true, result: await work() };
  } finally {
    await db.query('UPDATE job_locks SET locked_until = NULL, locked_by = NULL WHERE job = $1 AND locked_by = $2', [job, token]);
  }
}

const runs = (pid: number) => {
  /* A lock with our own number is of an earlier process: this one has not run a job yet. */
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

/*
 * At the start, before any job: frees what a process of this computer held that does not run any more (stopped or restarted in the
 * middle of a run), and closes the log of that run. Otherwise nothing would be called until the lock ends, up to an hour.
 */
export async function freeAbandonedLocks(db: Db): Promise<string[]> {
  const freed: string[] = [];
  for (const { job, locked_by } of await rows<{ job: string; locked_by: string }>('SELECT job, locked_by FROM job_locks WHERE locked_by IS NOT NULL', [], db)) {
    const [, host, pid] = /^(.*):(\d+):[0-9a-f-]{36}$/.exec(locked_by) ?? [];
    if (host !== os.hostname() || runs(Number(pid))) continue;
    if (!(await one('UPDATE job_locks SET locked_until = NULL, locked_by = NULL WHERE job = $1 AND locked_by = $2 RETURNING job', [job, locked_by], db))) continue;
    freed.push(job);
    const why = 'Interrupted: the server was stopped or restarted during it';
    if (job.startsWith('api-sync:'))
      await db.query("UPDATE api_sync_logs SET status = 'FAILED', finished_at = now(), error_message = $2 WHERE status = 'RUNNING' AND configuration_id::text = $1", [job.slice('api-sync:'.length), why]);
    else await db.query("UPDATE job_runs SET status = 'FAILED', finished_at = now(), error = $2 WHERE status = 'RUNNING' AND job = $1", [job, why]);
  }
  return freed;
}
