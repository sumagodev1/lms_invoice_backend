import { one, rows, transaction, type Db } from '../../db/database';
import type { Buyer, Seller } from '../../domain/invoice';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { audit, changes } from '../../lib/audit';
import { readBytes, removeFile, saveFile, sniff } from '../../lib/storage';

/*
 * The parties of a tax invoice: the company (the seller, PRD §10.2, §10.8) and the clients (Bill To, §10.3), one of which is the
 * default. Invoices are issued by the company, to the batch's client or else the default client (OPEN_QUESTIONS Q-11, Q-30). A
 * change applies to invoices issued afterwards only; each invoice keeps a copy of what it printed.
 */
const COMPANY = [
  'name', 'address', 'state', 'state_code', 'country', 'gstin', 'pan', 'email', 'phone', 'bank_name', 'bank_account_name',
  'bank_account_number', 'bank_ifsc', 'bank_branch', 'signatory_name', 'signatory_designation',
] as const;
const CLIENT = ['name', 'billing_address', 'state', 'state_code', 'country', 'gstin', 'buyer_name', 'vendor_code', 'engagement_order', 'is_active'] as const;

/* ── The company ───────────────────────────────────────────────────────────────────────────────────────────────────── */

/* The one company: the default profile. Others made before there was only one stay in the table and are not used. */
const getCompany = (db?: Db) =>
  one<Record<string, unknown> & { id: string; logo_document_id: string | null }>(
    `SELECT x.*, uc.name AS created_by_name, uu.name AS updated_by_name FROM company_profiles x
     LEFT JOIN users uc ON uc.id = x.created_by LEFT JOIN users uu ON uu.id = x.updated_by
     ORDER BY x.is_default DESC, x.is_active DESC, x.created_at LIMIT 1`,
    [],
    db,
  );
async function theCompany(db?: Db) {
  const c = await getCompany(db);
  if (!c) throw AppError.state('Enter the company first.');
  return c;
}

export const companyService = {
  get: () => getCompany(),

  async save(who: By, b: Record<string, unknown>) {
    try {
      return await transaction(async (tx) => {
        /* Two people entering the company at once make one, not two. */
        await tx.query('LOCK TABLE company_profiles IN SHARE ROW EXCLUSIVE MODE');
        const before = await getCompany(tx);
        const values = COMPANY.map((c) => b[c] ?? null);
        if (before)
          await tx.query(
            `UPDATE company_profiles SET ${COMPANY.map((c, i) => `${c} = $${i + 2}`).join(', ')}, is_default = true, is_active = true,
               updated_at = now(), updated_by = $${COMPANY.length + 2} WHERE id = $1`,
            [before.id, ...values, who.id],
          );
        else
          await tx.query(
            `INSERT INTO company_profiles (${COMPANY.join(', ')}, is_default, is_active, created_by, updated_by)
             VALUES (${COMPANY.map((_, i) => `$${i + 1}`).join(', ')}, true, true, $${COMPANY.length + 1}, $${COMPANY.length + 1})`,
            [...values, who.id],
          );
        const after = await theCompany(tx);
        const d = before ? changes(before, Object.fromEntries(COMPANY.map((c) => [c, after[c]]))) : { before: undefined, after };
        await audit(tx, who, { action: before ? 'company_profile.update' : 'company_profile.create', entity: 'company_profile', recordId: after.id, before: d.before, after: d.after });
        return after;
      });
    } catch (err) {
      if (violated(err) === 'uq_company_profiles_name') throw AppError.duplicate('A company profile kept from before already has this name');
      throw err;
    }
  },

  async setLogo(who: By, file: { originalname: string; buffer: Buffer }) {
    const type = sniff(file.originalname, file.buffer);
    if (!type || !['png', 'jpg'].includes(type.ext)) throw AppError.validation([{ field: 'file', message: 'The logo must be a PNG or JPG image' }]);
    if (file.buffer.length > 2 * 1024 * 1024) throw AppError.validation([{ field: 'file', message: 'The logo must be at most 2 MB' }]);
    const saved = await saveFile('company_logos', type.ext, file.buffer);
    try {
      return await transaction(async (tx) => {
        const before = await theCompany(tx);
        const d = (await one<{ id: string }>(
          `INSERT INTO documents (owner_type, owner_id, kind, file_name, mime_type, size_bytes, sha256, storage_key, uploaded_by)
           VALUES ('TEMPLATE', $1, 'LOGO', $2, $3, $4, $5, $6, $7) RETURNING id`,
          [before.id, file.originalname.slice(0, 255), type.mime, saved.size, saved.sha256, saved.key, who.id],
          tx,
        ))!;
        await tx.query('UPDATE company_profiles SET logo_document_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1', [before.id, d.id, who.id]);
        await audit(tx, who, { action: 'company_profile.logo', entity: 'company_profile', recordId: before.id, before: { logo_document_id: before.logo_document_id }, after: { logo_document_id: d.id } });
        return theCompany(tx);
      });
    } catch (err) {
      await removeFile(saved.key);
      throw err;
    }
  },

  removeLogo(who: By) {
    return transaction(async (tx) => {
      const before = await theCompany(tx);
      if (!before.logo_document_id) throw AppError.state('The company has no logo.');
      await tx.query('UPDATE company_profiles SET logo_document_id = NULL, updated_at = now(), updated_by = $2 WHERE id = $1', [before.id, who.id]);
      await audit(tx, who, { action: 'company_profile.logo_removed', entity: 'company_profile', recordId: before.id, before: { logo_document_id: before.logo_document_id }, after: { logo_document_id: null } });
      return theCompany(tx);
    });
  },

  async logo() {
    const id = (await getCompany())?.logo_document_id;
    const d = id ? await one<{ storage_key: string; mime_type: string }>('SELECT storage_key, mime_type FROM documents WHERE id = $1', [id]) : null;
    if (!d) throw AppError.notFound('The company has no logo');
    return { bytes: await readBytes(d.storage_key), mime_type: d.mime_type };
  },
};

/* ── Clients ───────────────────────────────────────────────────────────────────────────────────────────────────────── */
async function getClient(id: string, db?: Db) {
  const r = await one<Record<string, unknown>>(
    `SELECT x.*, uc.name AS created_by_name, uu.name AS updated_by_name FROM clients x
     LEFT JOIN users uc ON uc.id = x.created_by LEFT JOIN users uu ON uu.id = x.updated_by WHERE x.id = $1`,
    [id],
    db,
  );
  if (!r) throw AppError.notFound('Client not found');
  return r;
}

const unique = <T>(work: () => Promise<T>) =>
  work().catch((err) => {
    if (violated(err) === 'uq_clients_name') throw AppError.duplicate('A client with this name already exists');
    throw err;
  });

const cols = CLIENT as readonly string[];
export const clientsService = {
  list: (q: { active?: boolean }) =>
    rows(`SELECT * FROM clients WHERE ($1::boolean IS NULL OR is_active = $1) ORDER BY is_default DESC, lower(name)`, [q.active ?? null]),

  get: (id: string) => getClient(id),

  create(who: By, b: Record<string, unknown>) {
    return unique(() =>
      transaction(async (tx) => {
        const fields = cols.filter((c) => b[c] !== undefined);
        const first = !(await one(`SELECT 1 FROM clients WHERE is_default`, [], tx));
        const r = (await one<{ id: string }>(
          `INSERT INTO clients (${fields.join(', ')}, is_default, created_by, updated_by)
           VALUES (${fields.map((_, i) => `$${i + 1}`).join(', ')}, $${fields.length + 1}, $${fields.length + 2}, $${fields.length + 2}) RETURNING id`,
          [...fields.map((f) => b[f]), first && b.is_active !== false, who.id],
          tx,
        ))!;
        const after = await getClient(r.id, tx);
        await audit(tx, who, { action: `client.create`, entity: 'client', recordId: r.id, after });
        return after;
      }),
    );
  },

  update(who: By, id: string, b: Record<string, unknown>) {
    return unique(() =>
      transaction(async (tx) => {
        const before = await getClient(id, tx);
        await tx.query(`SELECT 1 FROM clients WHERE id = $1 FOR UPDATE`, [id]);
        if (b.is_active === false && before.is_default)
          throw AppError.state(`This is the default client. Make another one the default before switching it off.`);
        const next = Object.fromEntries(cols.map((c) => [c, b[c] === undefined ? (c === 'is_active' ? before[c] : null) : b[c]]));
        await tx.query(
          `UPDATE clients SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now(), updated_by = $${cols.length + 2} WHERE id = $1`,
          [id, ...cols.map((c) => next[c]), who.id],
        );
        const after = await getClient(id, tx);
        const d = changes(before, Object.fromEntries(cols.map((c) => [c, after[c]])));
        await audit(tx, who, { action: `client.update`, entity: 'client', recordId: id, before: d.before, after: d.after });
        return after;
      }),
    );
  },

  makeDefault(who: By, id: string) {
    return transaction(async (tx) => {
      const p = await getClient(id, tx);
      if (!p.is_active) throw AppError.state(`Switch the client on before making it the default.`);
      if (p.is_default) throw AppError.state(`This is already the default client.`);
      const old = await one<{ id: string }>(`SELECT id FROM clients WHERE is_default FOR UPDATE`, [], tx);
      if (old) await tx.query(`UPDATE clients SET is_default = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [old.id, who.id]);
      await tx.query(`UPDATE clients SET is_default = true, updated_at = now(), updated_by = $2 WHERE id = $1`, [id, who.id]);
      await audit(tx, who, { action: `client.make_default`, entity: 'client', recordId: id, before: { default: old?.id ?? null }, after: { default: id } });
      return getClient(id, tx);
    });
  },
};

const SELLER = `SELECT id, name, address, state, state_code, country, gstin, pan, email, phone, bank_name, bank_account_name, bank_account_number,
  bank_ifsc, bank_branch, signatory_name, signatory_designation, logo_document_id FROM company_profiles`;
const BUYER = `SELECT id, name, billing_address, state, state_code, country, gstin, buyer_name, vendor_code, engagement_order FROM clients`;

/* The seller of a new invoice: the company. */
export async function invoiceSeller(db: Db): Promise<Seller> {
  const s = await one<Seller>(`${SELLER} WHERE is_default AND is_active`, [], db);
  if (!s) throw AppError.state('Enter the company (Company and Settings) before issuing invoices.');
  return s;
}

/* The buyer of a new invoice: the batch's client, else the default client. */
export async function invoiceBuyer(db: Db, clientId: string | null): Promise<Buyer> {
  const b = clientId
    ? await one<Buyer & { is_active?: boolean }>(`${BUYER} WHERE id = $1 AND is_active`, [clientId], db)
    : await one<Buyer>(`${BUYER} WHERE is_default AND is_active`, [], db);
  if (!b)
    throw AppError.state(
      clientId ? 'The client of this batch is switched off.' : 'Set up the client billed (Settings → Clients) before issuing invoices.',
    );
  return b;
}
