import { one, rows, transaction, type Db } from '../../db/database';
import type { Buyer, Seller } from '../../domain/invoice';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { audit, changes } from '../../lib/audit';
import { readBytes, removeFile, saveFile, sniff } from '../../lib/storage';

/*
 * The parties of a tax invoice: company profiles (the seller, PRD §10.2, §10.8) and clients (Bill To, §10.3). One of each is the
 * default: invoices are issued by the default company profile, to the batch's client or else the default client
 * (OPEN_QUESTIONS Q-11, Q-30). A change applies to invoices issued afterwards only; each invoice keeps a copy of what it printed.
 */
const COMPANY = [
  'name', 'address', 'state', 'state_code', 'country', 'gstin', 'pan', 'email', 'phone', 'bank_name', 'bank_account_name',
  'bank_account_number', 'bank_ifsc', 'bank_branch', 'signatory_name', 'signatory_designation', 'is_active',
] as const;
const CLIENT = ['name', 'billing_address', 'state', 'state_code', 'country', 'gstin', 'buyer_name', 'vendor_code', 'engagement_order', 'is_active'] as const;

type Kind = 'company' | 'client';
const SPEC = {
  company: { table: 'company_profiles', columns: COMPANY, label: 'Company profile', entity: 'company_profile', uq: 'uq_company_profiles_name' },
  client: { table: 'clients', columns: CLIENT, label: 'Client', entity: 'client', uq: 'uq_clients_name' },
} as const;

export type CompanyInput = { [K in (typeof COMPANY)[number]]?: K extends 'is_active' ? boolean : string | null } & { name: string };
export type ClientInput = { [K in (typeof CLIENT)[number]]?: K extends 'is_active' ? boolean : string | null } & { name: string };

async function getParty(kind: Kind, id: string, db?: Db) {
  const s = SPEC[kind];
  const r = await one<Record<string, unknown>>(
    `SELECT x.*, uc.name AS created_by_name, uu.name AS updated_by_name FROM ${s.table} x
     LEFT JOIN users uc ON uc.id = x.created_by LEFT JOIN users uu ON uu.id = x.updated_by WHERE x.id = $1`,
    [id],
    db,
  );
  if (!r) throw AppError.notFound(`${s.label} not found`);
  return r;
}

const unique = <T>(kind: Kind, work: () => Promise<T>) =>
  work().catch((err) => {
    if (violated(err) === SPEC[kind].uq) throw AppError.duplicate(`A ${SPEC[kind].label.toLowerCase()} with this name already exists`);
    throw err;
  });

function partyService(kind: Kind) {
  const s = SPEC[kind];
  const cols = s.columns as readonly string[];
  return {
    list: (q: { active?: boolean }) =>
      rows(`SELECT * FROM ${s.table} WHERE ($1::boolean IS NULL OR is_active = $1) ORDER BY is_default DESC, lower(name)`, [q.active ?? null]),

    get: (id: string) => getParty(kind, id),

    create(who: By, b: Record<string, unknown>) {
      return unique(kind, () =>
        transaction(async (tx) => {
          const fields = cols.filter((c) => b[c] !== undefined);
          const first = !(await one(`SELECT 1 FROM ${s.table} WHERE is_default`, [], tx));
          const r = (await one<{ id: string }>(
            `INSERT INTO ${s.table} (${fields.join(', ')}, is_default, created_by, updated_by)
             VALUES (${fields.map((_, i) => `$${i + 1}`).join(', ')}, $${fields.length + 1}, $${fields.length + 2}, $${fields.length + 2}) RETURNING id`,
            [...fields.map((f) => b[f]), first && b.is_active !== false, who.id],
            tx,
          ))!;
          const after = await getParty(kind, r.id, tx);
          await audit(tx, who, { action: `${s.entity}.create`, entity: s.entity, recordId: r.id, after });
          return after;
        }),
      );
    },

    update(who: By, id: string, b: Record<string, unknown>) {
      return unique(kind, () =>
        transaction(async (tx) => {
          const before = await getParty(kind, id, tx);
          await tx.query(`SELECT 1 FROM ${s.table} WHERE id = $1 FOR UPDATE`, [id]);
          if (b.is_active === false && before.is_default)
            throw AppError.state(`This is the default ${s.label.toLowerCase()}. Make another one the default before switching it off.`);
          const next = Object.fromEntries(cols.map((c) => [c, b[c] === undefined ? (c === 'is_active' ? before[c] : null) : b[c]]));
          await tx.query(
            `UPDATE ${s.table} SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now(), updated_by = $${cols.length + 2} WHERE id = $1`,
            [id, ...cols.map((c) => next[c]), who.id],
          );
          const after = await getParty(kind, id, tx);
          const d = changes(before, Object.fromEntries(cols.map((c) => [c, after[c]])));
          await audit(tx, who, { action: `${s.entity}.update`, entity: s.entity, recordId: id, before: d.before, after: d.after });
          return after;
        }),
      );
    },

    makeDefault(who: By, id: string) {
      return transaction(async (tx) => {
        const p = await getParty(kind, id, tx);
        if (!p.is_active) throw AppError.state(`Switch the ${s.label.toLowerCase()} on before making it the default.`);
        if (p.is_default) throw AppError.state(`This is already the default ${s.label.toLowerCase()}.`);
        const old = await one<{ id: string }>(`SELECT id FROM ${s.table} WHERE is_default FOR UPDATE`, [], tx);
        if (old) await tx.query(`UPDATE ${s.table} SET is_default = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [old.id, who.id]);
        await tx.query(`UPDATE ${s.table} SET is_default = true, updated_at = now(), updated_by = $2 WHERE id = $1`, [id, who.id]);
        await audit(tx, who, { action: `${s.entity}.make_default`, entity: s.entity, recordId: id, before: { default: old?.id ?? null }, after: { default: id } });
        return getParty(kind, id, tx);
      });
    },
  };
}

export const companyProfilesService = {
  ...partyService('company'),

  async setLogo(who: By, id: string, file: { originalname: string; buffer: Buffer }) {
    const type = sniff(file.originalname, file.buffer);
    if (!type || !['png', 'jpg'].includes(type.ext)) throw AppError.validation([{ field: 'file', message: 'The logo must be a PNG or JPG image' }]);
    if (file.buffer.length > 2 * 1024 * 1024) throw AppError.validation([{ field: 'file', message: 'The logo must be at most 2 MB' }]);
    const saved = await saveFile('company_logos', type.ext, file.buffer);
    try {
      return await transaction(async (tx) => {
        const before = await getParty('company', id, tx);
        const d = (await one<{ id: string }>(
          `INSERT INTO documents (owner_type, owner_id, kind, file_name, mime_type, size_bytes, sha256, storage_key, uploaded_by)
           VALUES ('TEMPLATE', $1, 'LOGO', $2, $3, $4, $5, $6, $7) RETURNING id`,
          [id, file.originalname.slice(0, 255), type.mime, saved.size, saved.sha256, saved.key, who.id],
          tx,
        ))!;
        await tx.query('UPDATE company_profiles SET logo_document_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1', [id, d.id, who.id]);
        await audit(tx, who, { action: 'company_profile.logo', entity: 'company_profile', recordId: id, before: { logo_document_id: before.logo_document_id }, after: { logo_document_id: d.id } });
        return getParty('company', id, tx);
      });
    } catch (err) {
      await removeFile(saved.key);
      throw err;
    }
  },

  removeLogo(who: By, id: string) {
    return transaction(async (tx) => {
      const before = await getParty('company', id, tx);
      if (!before.logo_document_id) throw AppError.state('This company profile has no logo.');
      await tx.query('UPDATE company_profiles SET logo_document_id = NULL, updated_at = now(), updated_by = $2 WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'company_profile.logo_removed', entity: 'company_profile', recordId: id, before: { logo_document_id: before.logo_document_id }, after: { logo_document_id: null } });
      return getParty('company', id, tx);
    });
  },

  async logo(id: string) {
    const p = await getParty('company', id);
    const d = p.logo_document_id
      ? await one<{ storage_key: string; mime_type: string }>('SELECT storage_key, mime_type FROM documents WHERE id = $1', [p.logo_document_id])
      : null;
    if (!d) throw AppError.notFound('This company profile has no logo');
    return { bytes: await readBytes(d.storage_key), mime_type: d.mime_type };
  },
};

export const clientsService = partyService('client');

const SELLER = `SELECT id, name, address, state, state_code, country, gstin, pan, email, phone, bank_name, bank_account_name, bank_account_number,
  bank_ifsc, bank_branch, signatory_name, signatory_designation, logo_document_id FROM company_profiles`;
const BUYER = `SELECT id, name, billing_address, state, state_code, country, gstin, buyer_name, vendor_code, engagement_order FROM clients`;

/* The seller of a new invoice: the default company profile. */
export async function invoiceSeller(db: Db): Promise<Seller> {
  const s = await one<Seller>(`${SELLER} WHERE is_default AND is_active`, [], db);
  if (!s) throw AppError.state('Set up the company profile (Settings → Company profile) before issuing invoices.');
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
