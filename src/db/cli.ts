import { env } from '../config/env';
import { hashPassword } from '../lib/secrets';
import { connect, describe } from './connect';
import { migrate, pending } from './migrate';

/*
 * npm run db:status | db:migrate | admin:create. Each says first which database it uses. admin:create makes the first
 * Super Admin from ADMIN_NAME / ADMIN_EMAIL / ADMIN_PASSWORD, and never changes an existing user.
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
    } else {
      console.log('Usage: tsx src/db/cli.ts status | migrate | create-admin');
      process.exitCode = 1;
    }
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
