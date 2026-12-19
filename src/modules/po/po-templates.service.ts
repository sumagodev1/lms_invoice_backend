import { database, json, one, rows, transaction, type Db } from '../../db/database';
import type { Terms } from '../../domain/milestones/engine';
import { formatProblem, numberScope, renderNumber } from '../../domain/numbering';
import { buildPoContent, DEFAULT_BATCH_FIELDS, type BatchField, type PoMilestone, type TemplateVersionContent } from '../../domain/po';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { audit, changes } from '../../lib/audit';
import { today } from '../../lib/dates';
import { readBytes, removeFile, saveFile, sniff } from '../../lib/storage';
import { renderPurchaseOrder } from '../../pdf/purchase-order';
import { getSettings } from '../settings/settings';
import { poInputs } from './po-inputs';

/*
 * PO templates (PRD §11). A template has a code, a name and a scope (an Annexure and / or a program, or everything); its
 * content is in versions. A Draft version can be edited, previewed and activated; an activated version never changes again.
 * At most one version is active per scope, across templates: activating one deactivates the one it replaces, and every
 * activation and deactivation is recorded. PO generation takes the most specific active template that applies to the batch,
 * without the user choosing (§11.5). POs keep the template id and version they were made with.
 */
export interface VersionInput {
  title: string;
  company_name: string;
  company_address: string;
  company_gstin?: string | null;
  company_contact?: string | null;
  number_format: string;
  recipient_name?: string | null;
  recipient_address?: string | null;
  recipient_gstin?: string | null;
  intro_text?: string | null;
  batch_fields?: BatchField[];
  show_financial_details?: boolean;
  show_gst?: boolean;
  show_milestone_schedule?: boolean;
  terms_and_conditions?: string | null;
  signatory_name?: string | null;
  signatory_designation?: string | null;
  footer_text?: string | null;
  notes?: string | null;
}

export interface TemplateInput {
  code: string;
  name: string;
  description?: string | null;
  annexure_type_id?: string | null;
  program_id?: string | null;
  content: VersionInput;
}

const CONTENT = [
  'title', 'company_name', 'company_address', 'company_gstin', 'company_contact', 'number_format', 'recipient_name', 'recipient_address',
  'recipient_gstin', 'intro_text', 'batch_fields', 'show_financial_details', 'show_gst', 'show_milestone_schedule', 'terms_and_conditions',
  'signatory_name', 'signatory_designation', 'footer_text', 'notes',
] as const;

const scopeKey = (annexureId: string | null | undefined, programId: string | null | undefined) => `${annexureId ?? '*'}:${programId ?? '*'}`;

const TEMPLATE_SELECT = `SELECT t.id, t.code, t.name, t.description, t.annexure_type_id, a.name AS annexure_name, t.program_id,
    p.name AS program_name, t.scope_key,
    (SELECT json_build_object('id', v.id, 'version', v.version, 'activated_at', v.activated_at)
       FROM po_template_versions v WHERE v.template_id = t.id AND v.status = 'ACTIVE') AS active_version,
    (SELECT max(v.version) FROM po_template_versions v WHERE v.template_id = t.id) AS latest_version,
    (SELECT count(*) FROM purchase_orders po WHERE po.template_id = t.id)::int AS purchase_orders,
    t.created_at, t.updated_at
  FROM po_templates t
  LEFT JOIN annexure_types a ON a.id = t.annexure_type_id
  LEFT JOIN programs p ON p.id = t.program_id
  WHERE t.deleted_at IS NULL`;

const VERSION_SELECT = `SELECT v.id, v.template_id, t.code AS template_code, t.name AS template_name, t.annexure_type_id, t.program_id,
    v.version, v.scope_key, v.status, v.title, v.company_name, v.company_address, v.company_gstin, v.company_contact, v.logo_document_id,
    v.number_format, v.recipient_name, v.recipient_address, v.recipient_gstin, v.intro_text, v.batch_fields, v.show_financial_details,
    v.show_gst, v.show_milestone_schedule, v.terms_and_conditions, v.signatory_name, v.signatory_designation, v.footer_text, v.notes,
    v.activated_at, ua.name AS activated_by_name,
    (SELECT count(*) FROM purchase_orders po WHERE po.template_version_id = v.id)::int AS purchase_orders,
    v.created_at, uc.name AS created_by_name, v.updated_at
  FROM po_template_versions v
  JOIN po_templates t ON t.id = v.template_id
  LEFT JOIN users ua ON ua.id = v.activated_by
  LEFT JOIN users uc ON uc.id = v.created_by`;

type VersionRow = TemplateVersionContent & {
  annexure_type_id: string | null;
  program_id: string | null;
  scope_key: string;
  status: 'DRAFT' | 'ACTIVE' | 'INACTIVE';
  notes: string | null;
  activated_at: Date | null;
  purchase_orders: number;
};

export async function getVersion(id: string, db?: Db): Promise<VersionRow> {
  const v = await one<VersionRow>(`${VERSION_SELECT} WHERE v.id = $1 AND t.deleted_at IS NULL`, [id], db);
  if (!v) throw AppError.notFound('Template version not found');
  return v;
}

async function getTemplate(id: string, db?: Db) {
  const t = await one<{ id: string; scope_key: string; active_version: { id: string; version: number } | null }>(`${TEMPLATE_SELECT} AND t.id = $1`, [id], db);
  if (!t) throw AppError.notFound('PO template not found');
  const versions = await rows(
    `SELECT v.id, v.version, v.status, v.title, v.number_format, v.activated_at, ua.name AS activated_by_name,
            (SELECT count(*) FROM purchase_orders po WHERE po.template_version_id = v.id)::int AS purchase_orders, v.created_at, v.updated_at
     FROM po_template_versions v LEFT JOIN users ua ON ua.id = v.activated_by WHERE v.template_id = $1 ORDER BY v.version DESC`,
    [id],
    db,
  );
  return { ...t, versions };
}

function checkContent(c: VersionInput, prefix = 'body') {
  const problem = formatProblem(c.number_format);
  if (problem) throw AppError.validation([{ field: `${prefix}.number_format`, message: problem }]);
}

const values = (c: VersionInput) => [
  c.title, c.company_name, c.company_address, c.company_gstin ?? null, c.company_contact ?? null, c.number_format, c.recipient_name ?? null,
  c.recipient_address ?? null, c.recipient_gstin ?? null, c.intro_text ?? null, json(c.batch_fields ?? DEFAULT_BATCH_FIELDS),
  c.show_financial_details ?? true, c.show_gst ?? true, c.show_milestone_schedule ?? true, c.terms_and_conditions ?? null,
  c.signatory_name ?? null, c.signatory_designation ?? null, c.footer_text ?? null, c.notes ?? null,
];

async function insertVersion(db: Db, who: By, templateId: string, scope: string, version: number, c: VersionInput, logo: string | null) {
  return (await one<{ id: string }>(
    `INSERT INTO po_template_versions (template_id, version, scope_key, ${CONTENT.join(', ')}, logo_document_id, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $24)
     RETURNING id`,
    [templateId, version, scope, ...values(c), logo, who.id],
    db,
  ))!.id;
}

async function lockVersion(db: Db, id: string) {
  const v = await one<{ status: string; template_id: string; scope_key: string; version: number }>(
    `SELECT v.status, v.template_id, v.scope_key, v.version FROM po_template_versions v JOIN po_templates t ON t.id = v.template_id
     WHERE v.id = $1 AND t.deleted_at IS NULL FOR UPDATE OF v`,
    [id],
    db,
  );
  if (!v) throw AppError.notFound('Template version not found');
  return v;
}

const lockDraft = async (db: Db, id: string) => {
  const v = await lockVersion(db, id);
  if (v.status !== 'DRAFT') throw AppError.state('Only a draft version can be changed. Create a new version instead.');
  return v;
};

const uniqueCode = <T>(work: () => Promise<T>) =>
  work().catch((err) => {
    const c = violated(err);
    if (c === 'uq_po_templates_code') throw AppError.duplicate('A PO template with this code already exists');
    if (c === 'uq_po_template_active') throw AppError.state('Another template was activated for this scope at the same time. Try again.');
    throw err;
  });

/*
 * The active template version that applies to a batch: of its program and Annexure, else of its program, else of its
 * Annexure, else the one for everything. Null when none is active.
 */
export async function applicableVersion(db: Db, annexureTypeId: string, programId: string): Promise<VersionRow | null> {
  return one<VersionRow>(
    `${VERSION_SELECT}
     WHERE v.status = 'ACTIVE' AND t.deleted_at IS NULL
       AND (t.annexure_type_id IS NULL OR t.annexure_type_id = $1) AND (t.program_id IS NULL OR t.program_id = $2)
     ORDER BY (t.program_id IS NOT NULL) DESC, (t.annexure_type_id IS NOT NULL) DESC LIMIT 1`,
    [annexureTypeId, programId],
    db,
  );
}

export async function logoOf(db: Db, documentId: string | null): Promise<Buffer | null> {
  if (!documentId) return null;
  const d = await one<{ storage_key: string }>('SELECT storage_key FROM documents WHERE id = $1', [documentId], db);
  return d ? readBytes(d.storage_key).catch(() => null) : null;
}

/* Values to preview a template with when no batch is chosen: clearly examples (not a real rate or batch). */
function sampleInputs(): { terms: Terms; batch: Parameters<typeof buildPoContent>[0]['batch']; milestones: PoMilestone[]; revision: number } {
  const terms: Terms = {
    annexure: { id: 'sample', code: 'ANNEXURE_1', name: 'Annexure 1', workflow: 'ANNEXURE_1' },
    program: { id: 'sample', name: 'Sample Programme' },
    course: { id: 'sample', name: 'Sample Course', code: 'SAMPLE', category: null, duration_value: 3, duration_unit: 'MONTHS' },
    financial: {
      config_id: 'sample', version: 1, fee_per_student: '10000.00', fee_includes_gst: false, pricing_method: 'PER_CANDIDATE',
      billing_units: null, tax_treatment: 'TAXABLE', gst_rate: '18.00', bid_reference: null, effective_from: '2026-04-01', effective_to: null,
    },
    milestone_set: { id: 'sample', name: 'Sample', version: 1, effective_from: '2026-04-01', effective_to: null },
    milestones: [],
  };
  return {
    terms,
    batch: { id: 'sample', name: 'SAMPLE-001', centre_name: 'Sample Centre', external_id: null, client_po_number: null, batch_quantity: 30, approved_quantity: null,
      start_date: '2027-01-01', end_date: '2027-03-31' },
    milestones: [
      { sequence: 1, code: 'M1', name: 'Training Commencement', percentage: '50.00', expected_date: '2027-01-01' },
      { sequence: 2, code: 'M2', name: 'Course Completion & Certification', percentage: '40.00', expected_date: '2027-03-31' },
      { sequence: 3, code: 'M3', name: 'Job / Placement', percentage: '10.00', expected_date: '2027-06-29' },
    ],
    revision: 1,
  };
}

export const poTemplatesService = {
  list: (q: { search?: string; status?: 'ACTIVE' | 'NONE_ACTIVE' }) =>
    rows(
      `${TEMPLATE_SELECT}
       AND ($1::text IS NULL OR t.code ILIKE '%' || $1 || '%' OR t.name ILIKE '%' || $1 || '%')
       AND ($2::text IS NULL OR ($2 = 'ACTIVE') = EXISTS (SELECT 1 FROM po_template_versions v WHERE v.template_id = t.id AND v.status = 'ACTIVE'))
       ORDER BY lower(t.name)`,
      [q.search ?? null, q.status ?? null],
    ),

  get: (id: string) => getTemplate(id),

  create(who: By, b: TemplateInput) {
    checkContent(b.content, 'body.content');
    return uniqueCode(() =>
      transaction(async (tx) => {
        if (b.annexure_type_id && !(await one('SELECT 1 FROM annexure_types WHERE id = $1', [b.annexure_type_id], tx)))
          throw AppError.validation([{ field: 'body.annexure_type_id', message: 'Choose an Annexure type' }]);
        if (b.program_id && !(await one('SELECT 1 FROM programs WHERE id = $1 AND deleted_at IS NULL', [b.program_id], tx)))
          throw AppError.validation([{ field: 'body.program_id', message: 'Choose an existing program' }]);
        const scope = scopeKey(b.annexure_type_id, b.program_id);
        const t = (await one<{ id: string }>(
          `INSERT INTO po_templates (code, name, description, annexure_type_id, program_id, scope_key, created_by, updated_by)
           VALUES (upper($1), $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
          [b.code, b.name, b.description ?? null, b.annexure_type_id ?? null, b.program_id ?? null, scope, who.id],
          tx,
        ))!;
        const versionId = await insertVersion(tx, who, t.id, scope, 1, b.content, null);
        const after = await getTemplate(t.id, tx);
        await audit(tx, who, { action: 'po_template.create', entity: 'po_template', recordId: t.id, after: { ...after, first_version_id: versionId } });
        return after;
      }),
    );
  },

  update(who: By, id: string, b: { name?: string; description?: string | null }) {
    return transaction(async (tx) => {
      const before = await one<{ name: string; description: string | null }>(
        'SELECT name, description FROM po_templates WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id],
        tx,
      );
      if (!before) throw AppError.notFound('PO template not found');
      const after = { name: b.name ?? before.name, description: b.description === undefined ? before.description : b.description };
      await tx.query('UPDATE po_templates SET name = $2, description = $3, updated_at = now(), updated_by = $4 WHERE id = $1', [id, after.name, after.description, who.id]);
      const d = changes(before, after);
      await audit(tx, who, { action: 'po_template.update', entity: 'po_template', recordId: id, before: d.before, after: d.after });
      return getTemplate(id, tx);
    });
  },

  remove(who: By, id: string, reason: string) {
    return transaction(async (tx) => {
      const t = await getTemplate(id, tx);
      if (t.active_version) throw AppError.state('Deactivate the active version before removing the template.');
      await tx.query('UPDATE po_templates SET deleted_at = now(), updated_at = now(), updated_by = $2 WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'po_template.delete', entity: 'po_template', recordId: id, reason, before: t });
    });
  },

  newVersion(who: By, templateId: string, fromVersionId?: string) {
    return transaction(async (tx) => {
      /* Locked first: versions made at the same moment get their numbers one after the other. */
      await tx.query('SELECT 1 FROM po_templates WHERE id = $1 FOR NO KEY UPDATE', [templateId]);
      const t = await getTemplate(templateId, tx);
      const from = fromVersionId
        ? await getVersion(fromVersionId, tx)
        : await one<VersionRow>(`${VERSION_SELECT} WHERE v.template_id = $1 ORDER BY v.version DESC LIMIT 1`, [templateId], tx);
      if (!from || from.template_id !== templateId) throw AppError.validation([{ field: 'body.from_version_id', message: 'Choose a version of this template' }]);
      const next = (await one<{ next: number }>('SELECT coalesce(max(version), 0) + 1 AS next FROM po_template_versions WHERE template_id = $1', [templateId], tx))!.next;
      const id = await insertVersion(tx, who, templateId, t.scope_key, next, from as unknown as VersionInput, from.logo_document_id);
      await audit(tx, who, { action: 'po_template.new_version', entity: 'po_template_version', recordId: id, after: { template_id: templateId, version: next, copied_from: from.id } });
      return getVersion(id, tx);
    });
  },

  getVersion: (id: string) => getVersion(id),

  updateVersion(who: By, id: string, c: VersionInput) {
    checkContent(c);
    return transaction(async (tx) => {
      await lockDraft(tx, id);
      const before = await getVersion(id, tx);
      await tx.query(
        `UPDATE po_template_versions SET ${CONTENT.map((col, i) => `${col} = $${i + 2}${col === 'batch_fields' ? '::jsonb' : ''}`).join(', ')},
           updated_at = now(), updated_by = $${CONTENT.length + 2}
         WHERE id = $1`,
        [id, ...values(c), who.id],
      );
      const after = await getVersion(id, tx);
      const d = changes(before as unknown as Record<string, unknown>, Object.fromEntries(CONTENT.map((k) => [k, after[k as keyof VersionRow]])));
      await audit(tx, who, { action: 'po_template.update_version', entity: 'po_template_version', recordId: id, before: d.before, after: d.after });
      return after;
    });
  },

  removeVersion(who: By, id: string) {
    return transaction(async (tx) => {
      await lockDraft(tx, id);
      const v = await getVersion(id, tx);
      await tx.query('DELETE FROM po_template_versions WHERE id = $1', [id]);
      await audit(tx, who, { action: 'po_template.delete_version', entity: 'po_template_version', recordId: id, before: v });
    });
  },

  activate(who: By, id: string, reason: string | null) {
    return uniqueCode(() =>
      transaction(async (tx) => {
        const v = await lockVersion(tx, id);
        if (v.status === 'ACTIVE') throw AppError.state('This version is already active.');
        const current = await one<{ id: string; version: number; template_id: string }>(
          `SELECT id, version, template_id FROM po_template_versions WHERE scope_key = $1 AND status = 'ACTIVE' FOR UPDATE`,
          [v.scope_key],
          tx,
        );
        if (current) {
          await tx.query("UPDATE po_template_versions SET status = 'INACTIVE', updated_at = now(), updated_by = $2 WHERE id = $1", [current.id, who.id]);
          await tx.query(
            `INSERT INTO po_template_activations (template_version_id, action, scope_key, related_version_id, reason, acted_by)
             VALUES ($1, 'DEACTIVATED', $2, $3, $4, $5)`,
            [current.id, v.scope_key, id, reason ?? 'Replaced by a newly activated version', who.id],
          );
          await audit(tx, who, {
            action: 'po_template.deactivate',
            entity: 'po_template_version',
            recordId: current.id,
            reason: reason ?? 'Replaced by a newly activated version',
            before: { status: 'ACTIVE' },
            after: { status: 'INACTIVE', replaced_by: id },
          });
        }
        await tx.query(
          "UPDATE po_template_versions SET status = 'ACTIVE', activated_at = now(), activated_by = $2, updated_at = now(), updated_by = $2 WHERE id = $1",
          [id, who.id],
        );
        await tx.query(
          `INSERT INTO po_template_activations (template_version_id, action, scope_key, related_version_id, reason, acted_by)
           VALUES ($1, 'ACTIVATED', $2, $3, $4, $5)`,
          [id, v.scope_key, current?.id ?? null, reason, who.id],
        );
        await audit(tx, who, {
          action: 'po_template.activate',
          entity: 'po_template_version',
          recordId: id,
          reason,
          before: { status: v.status },
          after: { status: 'ACTIVE', replaced: current?.id ?? null },
        });
        return { activated: await getVersion(id, tx), replaced: current ? await getVersion(current.id, tx) : null };
      }),
    );
  },

  deactivate(who: By, id: string, reason: string) {
    return transaction(async (tx) => {
      const v = await lockVersion(tx, id);
      if (v.status !== 'ACTIVE') throw AppError.state('Only the active version can be deactivated.');
      await tx.query("UPDATE po_template_versions SET status = 'INACTIVE', updated_at = now(), updated_by = $2 WHERE id = $1", [id, who.id]);
      await tx.query(
        `INSERT INTO po_template_activations (template_version_id, action, scope_key, reason, acted_by) VALUES ($1, 'DEACTIVATED', $2, $3, $4)`,
        [id, v.scope_key, reason, who.id],
      );
      await audit(tx, who, { action: 'po_template.deactivate', entity: 'po_template_version', recordId: id, reason, before: { status: 'ACTIVE' }, after: { status: 'INACTIVE' } });
      return getVersion(id, tx);
    });
  },

  async history(templateId: string) {
    await getTemplate(templateId);
    const activations = await rows(
      `SELECT a.id, a.template_version_id, v.version, a.action, a.related_version_id, rv.version AS related_version,
              rt.code AS related_template_code, a.reason, u.name AS acted_by_name, a.acted_at
       FROM po_template_activations a
       JOIN po_template_versions v ON v.id = a.template_version_id
       LEFT JOIN po_template_versions rv ON rv.id = a.related_version_id
       LEFT JOIN po_templates rt ON rt.id = rv.template_id
       LEFT JOIN users u ON u.id = a.acted_by
       WHERE v.template_id = $1 ORDER BY a.acted_at DESC, a.id DESC`,
      [templateId],
    );
    const changesLog = await rows(
      `SELECT id, action, entity, record_id, before, after, reason, user_name, created_at FROM audit_logs
       WHERE (entity = 'po_template' AND record_id = $1)
          OR (entity = 'po_template_version' AND record_id IN (SELECT id::text FROM po_template_versions WHERE template_id = $1::uuid))
       ORDER BY created_at DESC, id DESC LIMIT 500`,
      [templateId],
    );
    return { activations, changes: changesLog };
  },

  /* Which version a PO of the batch would be made with, now. */
  async applicable(batchId: string) {
    const b = await one<{ annexure_type_id: string | null; program_id: string | null }>(
      'SELECT annexure_type_id, program_id FROM batches WHERE id = $1 AND deleted_at IS NULL',
      [batchId],
    );
    if (!b) throw AppError.notFound('Batch not found');
    if (!b.annexure_type_id || !b.program_id) return null;
    return applicableVersion(database(), b.annexure_type_id, b.program_id);
  },

  async setLogo(who: By, id: string, file: { originalname: string; buffer: Buffer }) {
    const type = sniff(file.originalname, file.buffer);
    if (!type || !['png', 'jpg'].includes(type.ext))
      throw AppError.validation([{ field: 'file', message: 'The logo must be a PNG or JPG image' }]);
    if (file.buffer.length > 2 * 1024 * 1024) throw AppError.validation([{ field: 'file', message: 'The logo must be at most 2 MB' }]);
    const saved = await saveFile('po_logos', type.ext, file.buffer);
    try {
      return await transaction(async (tx) => {
        await lockDraft(tx, id);
        const doc = (await one<{ id: string }>(
          `INSERT INTO documents (owner_type, owner_id, kind, file_name, mime_type, size_bytes, sha256, storage_key, uploaded_by)
           VALUES ('TEMPLATE', $1, 'LOGO', $2, $3, $4, $5, $6, $7) RETURNING id`,
          [id, file.originalname.slice(0, 255), type.mime, saved.size, saved.sha256, saved.key, who.id],
          tx,
        ))!;
        const before = await getVersion(id, tx);
        await tx.query('UPDATE po_template_versions SET logo_document_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1', [id, doc.id, who.id]);
        await audit(tx, who, { action: 'po_template.logo', entity: 'po_template_version', recordId: id, before: { logo_document_id: before.logo_document_id }, after: { logo_document_id: doc.id } });
        return getVersion(id, tx);
      });
    } catch (err) {
      await removeFile(saved.key);
      throw err;
    }
  },

  removeLogo(who: By, id: string) {
    return transaction(async (tx) => {
      await lockDraft(tx, id);
      const before = await getVersion(id, tx);
      if (!before.logo_document_id) throw AppError.state('This version has no logo.');
      await tx.query('UPDATE po_template_versions SET logo_document_id = NULL, updated_at = now(), updated_by = $2 WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'po_template.logo_removed', entity: 'po_template_version', recordId: id, before: { logo_document_id: before.logo_document_id }, after: { logo_document_id: null } });
      return getVersion(id, tx);
    });
  },

  async logo(id: string) {
    const v = await getVersion(id);
    const d = v.logo_document_id
      ? await one<{ storage_key: string; mime_type: string; size_bytes: number }>('SELECT storage_key, mime_type, size_bytes FROM documents WHERE id = $1', [v.logo_document_id])
      : null;
    if (!d) throw AppError.notFound('This version has no logo');
    return { bytes: await readBytes(d.storage_key), mime_type: d.mime_type };
  },

  /* A preview PDF: with the values of an approved batch, or with example values. Never stored, never numbered. */
  async preview(id: string, batchId?: string): Promise<Buffer> {
    const db = database();
    const v = await getVersion(id, db);
    const date = today();
    let content;
    if (batchId) {
      const i = await poInputs(db, batchId);
      const last = await one<{ last_value: number }>(
        "SELECT last_value FROM number_sequences WHERE series = 'PO' AND scope = $1",
        [numberScope(v.number_format, date)],
        db,
      );
      content = buildPoContent({
        number: renderNumber(v.number_format, date, (last?.last_value ?? 0) + 1),
        date,
        template: v,
        batch: i.batch,
        terms: i.terms,
        snapshotRevision: i.revision,
        milestones: i.milestones,
        basis: (await getSettings(db)).po_quantity_basis,
      });
    } else {
      const s = sampleInputs();
      content = buildPoContent({
        number: renderNumber(v.number_format, date, 1),
        date,
        template: v,
        batch: s.batch,
        terms: s.terms,
        snapshotRevision: s.revision,
        milestones: s.milestones,
        basis: 'ORIGINAL',
      });
    }
    return renderPurchaseOrder(content, { logo: await logoOf(db, v.logo_document_id), preview: true });
  },
};
