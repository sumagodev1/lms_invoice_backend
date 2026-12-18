/*
 * npm run env:fill: asks for the database password and the first Super Admin, saves them in .env and says whether the database
 * of .env accepts them. Passwords are not shown while typed and not printed. It creates the database only after a typed "yes",
 * and only one on this computer whose name ends in _test.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';

const file = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
const offline = process.argv.includes('--offline');
let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const now = () => dotenv.parse(text);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
let hidden = false;
const write = rl._writeToOutput.bind(rl);
/* While hidden, only the question itself may reach the screen (readline writes it again after a backspace). */
rl._writeToOutput = (s) => write(hidden ? (s.startsWith(rl.getPrompt()) ? rl.getPrompt() : '') : s);
const lines = rl[Symbol.asyncIterator]();
const ask = async (question, { secret = false } = {}) => {
  rl.setPrompt(question);
  rl.prompt();
  hidden = secret;
  const { value, done } = await lines.next();
  hidden = false;
  if (secret) process.stdout.write('\n');
  if (done) throw new Error('Stopped. Nothing more was saved.');
  return value;
};

/* Quoted only when needed, and read back to be sure that the same value arrives. */
const save = (key, value) => {
  for (const written of [value, `'${value}'`, `"${value}"`, `\`${value}\``]) {
    const next = new RegExp(`^${key}=.*$`, 'm').test(text) ? text.replace(new RegExp(`^${key}=.*$`, 'm'), () => `${key}=${written}`) : `${text.trimEnd()}\n${key}=${written}\n`;
    if (dotenv.parse(next)[key] !== value) continue;
    text = next;
    fs.writeFileSync(file, text);
    return;
  }
  throw new Error(`${key} has characters that cannot be written to .env. Choose another one.`);
};
const until = async (question, wrong, o) => {
  for (;;) {
    const v = await ask(question, o);
    const why = wrong(v);
    if (!why) return v;
    console.log(`  ${why}`);
  }
};

const login = (database) => {
  const e = now();
  return new pg.Client({ host: e.DB_HOST, port: Number(e.DB_PORT || 5432), user: e.DB_USER, password: e.DB_PASSWORD, database, connectionTimeoutMillis: 8000 });
};
const tryLogin = async () => {
  const c = login(now().DB_NAME);
  try {
    await c.connect();
    await c.end();
    return 'ok';
  } catch (e) {
    return e.code ?? e.message;
  }
};

try {
  const { DB_NAME, DB_HOST, DB_USER } = now();
  console.log(`\nDatabase: ${DB_NAME} on ${DB_HOST}. Passwords stay invisible while you type them. Press Enter after each answer.\n`);
  save('DB_USER', (await ask(`PostgreSQL user name [${DB_USER}]: `)).trim() || DB_USER);
  for (;;) {
    save('DB_PASSWORD', await until('PostgreSQL password: ', (v) => (v ? '' : 'It is empty.'), { secret: true }));
    if (offline) break;
    const r = await tryLogin();
    if (r === 'ok') {
      console.log('  The database accepts it.');
      break;
    }
    if (r === '3D000') {
      console.log(`  The password is right, but there is no database ${DB_NAME} yet.`);
      if (!['localhost', '127.0.0.1'].includes(DB_HOST) || !/^[a-z0-9_]+_test$/.test(DB_NAME)) throw new Error('Create it first, then run this again.');
      if ((await ask(`  Create the empty database ${DB_NAME} now? Type yes: `)).trim().toLowerCase() !== 'yes') throw new Error('Not created. Run this again when it is there.');
      const c = login('postgres');
      await c.connect();
      await c.query(`CREATE DATABASE ${DB_NAME} ENCODING 'UTF8' TEMPLATE template0`);
      await c.end();
      console.log('  Created.');
      break;
    }
    console.log(r === '28P01' || r === '28000' ? '  PostgreSQL does not accept this user name and password. Try again (Ctrl+C stops).' : `  Could not connect: ${r}. Try again (Ctrl+C stops).`);
  }
  console.log('\nThe first Super Admin of the module:');
  save('ADMIN_NAME', (await until('Name: ', (v) => (v.trim().length >= 2 ? '' : 'At least 2 characters.'))).trim());
  save('ADMIN_EMAIL', (await until('Email: ', (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()) ? '' : 'That is not an email address.'))).trim());
  for (;;) {
    const p = await until('New password (10 or more characters, letters and digits): ', (v) => (v.length >= 10 && /[a-z]/i.test(v) && /\d/.test(v) ? '' : 'At least 10 characters, with letters and digits.'), { secret: true });
    if ((await ask('The same password again: ', { secret: true })) === p) {
      save('ADMIN_PASSWORD', p);
      break;
    }
    console.log('  They are not the same.');
  }
  console.log('\nSaved in .env. Go back to Claude and say: go ahead.');
} catch (e) {
  console.log(`\n${e.message}`);
  process.exitCode = 1;
} finally {
  rl.close();
}
