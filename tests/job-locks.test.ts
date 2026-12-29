import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { beforeAll, expect, it } from 'vitest';
import { freeAbandonedLocks, withJobLock } from '../src/jobs/locks';
import { createTestContext, type TestContext } from './helpers/app';

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});

it('a run cut off by a restart does not hold up the next ones; a run that still goes on, or on another computer, does', async () => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  const c = (await t.db.query<{ id: string }>("INSERT INTO api_configurations (name, base_url, endpoint) VALUES ('Test', 'https://api.example.test', '/x') RETURNING id")).rows[0]!.id;
  const held = (job: string, host: string, pid: number) => t.db.query("INSERT INTO job_locks (job, locked_until, locked_by) VALUES ($1, now() + interval '1 hour', $2)", [job, `${host}:${pid}:${randomUUID()}`]);
  await held(`api-sync:${c}`, os.hostname(), gone);
  await held('api-sync', os.hostname(), process.pid);
  await held('goes-on', os.hostname(), process.ppid);
  await held('elsewhere', 'another-computer', gone);
  await t.db.query("INSERT INTO api_sync_logs (configuration_id, trigger) VALUES ($1, 'SCHEDULED')", [c]);
  await t.db.query("INSERT INTO job_runs (job) VALUES ('api-sync'), ('goes-on')");
  expect((await withJobLock(t.db, 'api-sync', 60, async () => 1)).ran).toBe(false);

  expect((await freeAbandonedLocks(t.db)).sort()).toEqual(['api-sync', `api-sync:${c}`]);
  expect((await withJobLock(t.db, 'api-sync', 60, async () => 1)).ran).toBe(true);
  for (const job of ['goes-on', 'elsewhere']) expect((await withJobLock(t.db, job, 60, async () => 1)).ran).toBe(false);
  expect((await t.db.query('SELECT status, error_message FROM api_sync_logs')).rows).toEqual([{ status: 'FAILED', error_message: 'Interrupted: the server was stopped or restarted during it' }]);
  expect((await t.db.query('SELECT job, status FROM job_runs ORDER BY job')).rows).toEqual([{ job: 'api-sync', status: 'FAILED' }, { job: 'goes-on', status: 'RUNNING' }]);
  expect(await freeAbandonedLocks(t.db)).toEqual([]);
});
