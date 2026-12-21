# SARTHI Invoicing API

Purchase orders, Annexure-wise invoices, milestones, payments, dashboard and reports (PRD v3.0).
Endpoints: [docs/API.md](docs/API.md). The screens are in their own repository,
[lms_invoice_front](https://github.com/sumagodev1/lms_invoice_front). The PRD and the list of open business rules (the "Q-" numbers in
the code) are kept with the project, not here.

## Work on it

Node.js 20 or newer.

```
npm ci
npm test              # every test uses its own in-memory database; no server, no .env
npm run typecheck
npm run docs:api      # after adding or changing an endpoint
```

To try it with the panel and made-up data: `npm run demo` (port 5201, in memory, never a real database; it lists its sign-ins), then
`npm run dev` in [lms_invoice_front](https://github.com/sumagodev1/lms_invoice_front).

To try it on PostgreSQL, only with an empty database on this computer whose name ends in `_test` (anything else is refused):

```
npm run env:fill      # asks for the password and the first Super Admin, saves them in .env; can create the database
npm run pg:look       # what is in the database; read-only
npm run db:migrate    # writes: tables and defaults
npm run admin:create  # writes: the first Super Admin
npm run test:pg       # the same tests; each file in a schema of its own, dropped afterwards
npm run pg:check      # writes made-up records that stay; sends requests at the same moment. Use a database you will delete
```

To keep your own data on one computer without a database server: copy `.env.example` to `.env`, set `DB_DRIVER=pglite`, `PGLITE_DIR=data/db`,
`SESSION_SECRET`, `SECRETS_KEY` and the three `ADMIN_` values, then `npm run db:migrate`, `npm run admin:create`, `npm run dev`.

## Deploy

Needs Node.js 20+, PostgreSQL 13+ with an **empty database of its own** (not an existing SARTHI or other database), a folder for the
files, and a reverse proxy that adds HTTPS.

1. `npm ci` and `npm run build` (then `npm prune --omit=dev` if the server should hold only what it runs).
2. `.env` from `.env.example` with `NODE_ENV=production`, the database, `SESSION_SECRET`, `SECRETS_KEY`, `CORS_ORIGINS` and an
   absolute `STORAGE_DIR` outside the release folder.
3. `npm run db:migrate:prod`: prints the database it uses first, then creates the tables and the default Annexure milestones,
   roles and settings. **Writes to that database.**
4. `npm run admin:create:prod`: the first Super Admin (an existing user is never changed). Then remove `ADMIN_PASSWORD` from `.env`.
5. `npm start` under a process manager that restarts it. It refuses to start while migrations are pending.
   Health check: `GET /api/v1/health` (the process only; it does not query the database).
6. On screen or through the API, before the first PO or invoice: company profile, client, course rates, PO template, number formats,
   users. Nothing is pre-filled with sample data.
7. For automatic invoices: the `SMTP_…` settings in `.env` (without them mails wait), then the switch and the mail IDs on the page of
   each Annexure. For courses started in IPP: a connection under Batch API, "Fill in the IPP settings".

**Update:** back up, `npm ci`, `npm run build`, `npm run db:migrate:prod`, restart. Migrations only go forward and an applied one is
never edited (its checksum is verified). To go back after a migration has run, restore the backup.

**Removing test data (a test system only):** `npm run data:reset:prod` counts what would go and changes nothing. It removes
batches, purchase orders, invoices, payments, verifications, mails, notifications, their stored files, the document counters (the
next invoice is 0001 again) and the audit log, and keeps users, roles, settings, Annexures, PO templates, API connections,
programs, courses, centres, fees, clients and the company. `-- --masters` also removes programs, courses, centres, fees, clients
and the company. `-- --all` removes everything but the Super Admin users: the other users, the IPP connection, PO templates, the
company, and any change to the roles, Annexures and settings, which come back as on a new installation. It removes only when run
again with `-- --yes <database name>` (add `--masters` or `--all` as above). Back up first,
switch off automatic invoices on the Annexures, and never run it on a system with real invoices. Started batches of IPP come back
at the next synchronization.

**Back up the database and `STORAGE_DIR` together**, and keep `SECRETS_KEY` somewhere safe. An issued PDF is stored once and never
made again: a database without its files has invoices that cannot be downloaded.

**More than one process:** each needs the same `STORAGE_DIR` (a shared disk). The scheduled jobs lock themselves, so one run happens
at a time. Rate limits are counted per process.

**Scheduled jobs:** milestone status and reminders every 60 minutes, API sync when a configuration is due (it can also start the
batches another system has started), and every minute the automatic invoices and their mail. Invoices are issued only for an Annexure
whose switch is on; it is off at first. All can run again at any time: an invoice is never issued twice. Runs are listed at `GET /jobs/runs`. `job_runs` gains about 1,500 rows a day; old rows may be deleted.
