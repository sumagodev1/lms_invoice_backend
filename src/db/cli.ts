import { env } from '../config/env';
import { hashPassword } from '../lib/secrets';
import { connect, describe } from './connect';
import { migrate, pending } from './migrate';
import { KEPT, KEPT_ALL, resetTestData } from './reset';

/*
 * npm run db:status | db:migrate | admin:create | data:reset. Each says first which database it uses. admin:create makes the
 * first Super Admin from ADMIN_NAME / ADMIN_EMAIL / ADMIN_PASSWORD, and never changes an existing user.
 *
 * data:reset removes the data entered while testing (src/db/reset.ts). On its own it only counts; it removes only with
 * --yes followed by the name of the database, typed out:
 *   npm run data:reset                              what would be removed
 *   npm run data:reset -- --masters                 the same, with programs, courses, centres, fees, clients and company
 *   npm run data:reset -- --all                     everything but the Super Admin users, as on a new installation
 *   npm run data:reset -- --yes <database name>     removes it (add --masters or --all as above)
 */
async function main() {
  const command = process.argv[2];
  const db = await connect();
  console.log(`Database: ${describe()}`);
  try {
    if (command === 'status') {
      const p = await pending(db);
      console.log(p.length ? `Pending migrations:\n  ${p.join('\n  ')}` : 'No pending migrations.');
    } else if (command === 'migrate') {
      const ran = await migrate(db);
      console.log(ran.length ? `Ran:\n  ${ran.join('\n  ')}` : 'Nothing to run.');
    } else if (command === 'create-admin') {
      if ((await pending(db)).length) throw new Error('Run the pending migrations first (npm run db:migrate).');
      if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (at least 10 characters).');
      const exists = await db.query('SELECT 1 FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL', [env.ADMIN_EMAIL]);
      if (exists.rows.length) {
        console.log('A user with this email already exists; nothing changed.');
        return;
      }
      const role = await db.query<{ id: string }>("SELECT id FROM roles WHERE is_super AND deleted_at IS NULL ORDER BY created_at LIMIT 1");
      if (!role.rows[0]) throw new Error('No Super Admin role found.');
      await db.query('INSERT INTO users (name, email, password_hash, role_id) VALUES ($1, $2, $3, $4)', [
        env.ADMIN_NAME ?? 'Super Admin',
        env.ADMIN_EMAIL,
        await hashPassword(env.ADMIN_PASSWORD),
        role.rows[0].id,
      ]);
      console.log(`Super Admin ${env.ADMIN_EMAIL} created (1 row added to users).`);
    } else if (command === 'reset-test-data') {
      await reset(db, process.argv.slice(3));
    } else {
      console.log('Usage: tsx src/db/cli.ts status | migrate | create-admin | reset-test-data [--masters | --all] [--yes <database name>]');
      process.exitCode = 1;
    }
  } finally {
    await db.close();
  }
}

async function reset(db: Awaited<ReturnType<typeof connect>>, args: string[]) {
  if ((await pending(db)).length) throw new Error('Run the pending migrations first (npm run db:migrate).');
  const all = args.includes('--all');
  const masters = all || args.includes('--masters');
  const yes = args.indexOf('--yes');
  const typed = yes >= 0 ? args[yes + 1] : undefined;
  const name = (await db.query<{ name: string }>('SELECT current_database() AS name')).rows[0]!.name;
  if (yes >= 0 && typed !== name) throw new Error(`--yes must be followed by the name of this database, ${name}. Nothing was changed.`);
  const automatic = (await db.query<{ name: string }>('SELECT name FROM annexure_types WHERE auto_invoice AND is_active ORDER BY name')).rows.map((r) => r.name);
  const r = await resetTestData(db, { masters, all, apply: typed === name });
  const rows = r.removed.filter((x) => x.rows > 0);
  console.log(r.applied ? 'Removed:' : 'Would remove (nothing is changed yet):');
  console.log(rows.length ? rows.map((x) => `  ${x.table.padEnd(36)} ${x.rows}`).join('\n') : '  nothing');
  console.log(r.applied ? `Stored files removed: ${r.files}` : `Stored files: ${r.files}`);
  if (all) {
    console.log(`Kept: ${KEPT_ALL[0]} (${r.kept!.join(', ')}); ${KEPT_ALL[1]}.`);
    console.log(r.applied
      ? 'Sign in as a Super Admin and enter again what is needed: the company and its logo, clients, centres, programs and courses, the Annexures and their mail addresses, the IPP connection, the users.'
      : 'Also removed: every other user, the IPP connection, PO templates, the company and its logo, and any change made to the roles, Annexures and settings.');
  } else console.log(`Kept: ${[...KEPT, ...(masters ? [] : ['programs, courses, centres, course fees, clients and company profiles'])].join('; ')}.`);
  if (!masters && automatic.length)
    console.log(`Note: started batches come back at the next synchronization, and their course fees are kept. ${automatic.join(', ')} issue(s) invoices by themselves: switch that off first, or invoices that are due are issued and mailed again within minutes.`);
  if (!r.applied) console.log(`To remove it, run again with: --yes ${name}${all ? ' --all' : masters ? ' --masters' : ''}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
