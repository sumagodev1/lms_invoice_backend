import { z } from 'zod';
import { rows } from '../db/database';
import { Api, by } from '../http/api';
import { AppError } from '../http/errors';
import { ok } from '../http/respond';
import { audit } from '../lib/audit';
import { database } from '../db/database';
import { jobOf, JOBS, runJob } from './jobs';

/* The scheduled jobs: their last runs, and running one now. */
export const jobsApi = new Api('Scheduled jobs');

jobsApi.get(
  '/jobs',
  { auth: 'user', can: 'settings.view', summary: 'The scheduled jobs and their last run' },
  async (c) => {
    const last = await rows<{ job: string }>(
      `SELECT DISTINCT ON (job) job, id, started_at, finished_at, status, summary, error FROM job_runs ORDER BY job, started_at DESC`,
    );
    ok(c.res, JOBS.map((j) => ({ key: j.key, label: j.label, every_minutes: j.everyMinutes, last_run: last.find((r) => r.job === j.key) ?? null })));
  },
);

jobsApi.get(
  '/jobs/runs',
  {
    auth: 'user',
    can: 'settings.view',
    summary: 'Recent job runs, newest first',
    query: z.object({ job: z.string().max(40).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict(),
  },
  async (c) =>
    ok(
      c.res,
      await rows(
        'SELECT id, job, started_at, finished_at, status, summary, error FROM job_runs WHERE ($1::text IS NULL OR job = $1) ORDER BY started_at DESC LIMIT $2',
        [c.query.job ?? null, c.query.limit],
      ),
    ),
);

jobsApi.post(
  '/jobs/:job/run',
  {
    auth: 'user',
    can: 'settings.configure',
    summary: 'Runs a job now (e.g. refresh milestone status after changing a setting)',
    params: z.object({ job: z.string().max(40) }).strict(),
    notFound: 'Job not found',
  },
  async (c) => {
    const job = jobOf(c.params.job);
    if (!job) throw AppError.notFound('Job not found');
    await audit(database(), by(c), { action: 'job.run', entity: 'job', recordId: job.key });
    const r = await runJob(job);
    if (!r.ran) throw AppError.conflict('This job is already running.');
    ok(c.res, r, r.status === 'SUCCESS' ? 'Job done' : 'Job failed');
  },
);
