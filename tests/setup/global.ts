import { rm } from 'node:fs/promises';
import path from 'node:path';

/* Files the tests upload go to storage/test (vitest.config.ts); removed before and after every run. */
const dir = path.resolve(__dirname, '..', '..', 'storage', 'test');

export async function setup() {
  await rm(dir, { recursive: true, force: true });
}

export async function teardown() {
  await rm(dir, { recursive: true, force: true });
}
