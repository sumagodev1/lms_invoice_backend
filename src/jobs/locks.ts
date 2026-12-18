import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { one, type Db } from '../db/database';

/*
 * One run of a job at a time, across processes: a run takes the job's row in job_locks until `locked_until` and frees it when
 * it ends. A crashed run frees itself when `locked_until` passes.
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
