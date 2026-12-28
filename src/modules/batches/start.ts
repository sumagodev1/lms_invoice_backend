import { database, one, rows, type Db } from '../../db/database';
import { initializeFinancialWorkflow, PROBLEM_TEXT, resolveTerms } from '../../domain/milestones/engine';
import type { By } from '../../http/api';
import { audit } from '../../lib/audit';
import { displayDate } from '../../lib/format';
import { logger } from '../../lib/logger';
import { notify } from '../notifications/notifications.service';
import { studentsFromSql } from './source-system';

/*
 * From a started course to its invoices without a step in between (OPEN_QUESTIONS Q-45):
 * - the Annexure configured for a course (by its active course fee) is the one of its batches;
 * - a batch that has started in the other system is approved by the system as soon as nothing is missing, which includes a
 *   person configuring that batch (Q-65);
 * - an approved batch starts its milestones the moment its configurations are in force.
 * What still misses something waits in the lobby, which says what.
 */

/* The Annexures a course has active fees for, on a date (null = on any). */
async function annexuresOfCourse(db: Db, courseId: string, on: string | null): Promise<string[]> {
  const list = await rows<{ id: string }>(
    `SELECT DISTINCT f.annexure_type_id AS id FROM course_financial_configs f JOIN annexure_types a ON a.id = f.annexure_type_id
     WHERE f.course_id = $1 AND f.status = 'ACTIVE' AND a.is_active
       AND ($2::date IS NULL OR (f.effective_from <= $2::date AND (f.effective_to IS NULL OR f.effective_to >= $2::date)))`,
    [courseId, on],
    db,
  );
  return list.map((a) => a.id);
}

/* The Annexure of a course on a date, when there is exactly one. */
export async function annexureOfCourse(db: Db, courseId: string, on: string | null): Promise<string | null> {
  const list = await annexuresOfCourse(db, courseId, on);
  return list.length === 1 ? list[0]! : null;
}

/* ── What a batch still needs before its milestones can start ─────────────────────────────────────────────────────── */
export type NeedCode = 'VALUES' | 'COURSE' | 'SWITCHED_OFF' | 'ANNEXURE' | 'ANNEXURE_CHOICE' | 'FEE' | 'MILESTONES' | 'FEE_TERMS' | 'CONFIGURE' | 'STUDENTS' | 'DIFFERENCES';
export interface Need {
  code: NeedCode;
  text: string;
}

export interface WaitingBatch {
  id: string;
  status: string;
  program_id: string | null;
  course_id: string | null;
  name: string | null;
  batch_quantity: number | null;
  approved_quantity: number | null;
  start_date: string | null;
  end_date: string | null;
  annexure_type_id: string | null;
  external_course: { id: string | null; code: string | null; name: string | null } | null;
  students_from: string | null;
  source: string;
  configured_at: Date | string | null;
}
export const WAITING_COLUMNS = `b.id, b.status, b.program_id, b.course_id, b.name, b.batch_quantity, b.approved_quantity, b.start_date, b.end_date,
  b.annexure_type_id, b.external_course, ${studentsFromSql('b')} AS students_from, b.source, b.configured_at`;

export async function needsOf(db: Db, b: WaitingBatch): Promise<Need[]> {
  const out: Need[] = [];
  const values = ([['name', b.name], ['quantity', b.batch_quantity], ['start date', b.start_date], ['end date', b.end_date], ['program', b.program_id]] as const)
    .filter(([, v]) => v == null)
    .map(([k]) => k);
  if (values.length) out.push({ code: 'VALUES', text: `Enter the ${values.join(', ')} of the batch` });
  if (!b.course_id) {
    const there = b.external_course?.name;
    out.push({ code: 'COURSE', text: there ? `Confirm which course "${there}" is here` : 'Choose the course' });
    return out;
  }
  const off = await one<{ program: boolean; course: boolean; annexure: boolean }>(
    `SELECT coalesce((SELECT NOT is_active FROM programs WHERE id = $1), false) AS program, (SELECT NOT is_active FROM courses WHERE id = $2) AS course,
            coalesce((SELECT NOT is_active FROM annexure_types WHERE id = $3), false) AS annexure`,
    [b.program_id, b.course_id, b.annexure_type_id],
    db,
  );
  const names = [off?.program && 'program', off?.course && 'course', off?.annexure && 'Annexure'].filter(Boolean);
  if (names.length) out.push({ code: 'SWITCHED_OFF', text: `The ${names.join(' and the ')} of this batch ${names.length > 1 ? 'are' : 'is'} switched off` });
  if (!b.annexure_type_id) {
    const all = await annexuresOfCourse(db, b.course_id, null);
    if (!all.length) out.push({ code: 'ANNEXURE', text: 'Choose the Annexure of this course and enter its fee' });
    else if (b.start_date && !(await annexuresOfCourse(db, b.course_id, b.start_date)).length)
      out.push({ code: 'FEE', text: `The fee of this course is not in force on ${displayDate(b.start_date)}, the start date of the batch` });
    else if (all.length > 1) out.push({ code: 'ANNEXURE_CHOICE', text: 'This course has more than one Annexure: choose the one of this batch' });
  } else if (b.start_date) {
    const r = await resolveTerms(db, { ...b, status: 'APPROVED' });
    const on = `${displayDate(b.start_date)}, the start date of the batch`;
    if ('problem' in r && r.problem === 'NO_FINANCIAL_CONFIG') out.push({ code: 'FEE', text: `The course has no fee under the Annexure of this batch on ${on}` });
    else if ('problem' in r && r.problem === 'NO_MILESTONE_CONFIG') out.push({ code: 'MILESTONES', text: `The payment terms of the Annexure are not in force on ${on}: let them apply from that day or earlier` });
    else if ('problem' in r && r.problem === 'PINNED_SET_NOT_ACTIVE') out.push({ code: 'FEE_TERMS', text: `The course fee is tied to one version of the payment terms, which is not in force on ${on}: deactivate this fee, then configure the batch again` });
    else if ('problem' in r && r.problem !== 'NOT_APPROVED') out.push({ code: 'MILESTONES', text: PROBLEM_TEXT[r.problem] });
  }
  /* Q-65: a started batch is configured on its own, by a person, also when its course has a fee (which is then filled in). */
  if (b.status === 'DRAFT' && b.source === 'API' && !b.configured_at && !out.some((n) => n.code === 'ANNEXURE' || n.code === 'FEE'))
    out.push({ code: 'CONFIGURE', text: 'Configure this batch: the Annexure and fee of its course are filled in' });
  /* Never invoiced on the places of the batch while the system that keeps the students has not said how many there are. */
  if (b.students_from && !(b.approved_quantity && b.approved_quantity > 0)) out.push({ code: 'STUDENTS', text: `${b.students_from} has not given the number of students yet` });
  if (await one("SELECT 1 FROM batch_sync_conflicts WHERE batch_id = $1 AND status = 'OPEN'", [b.id], db))
    out.push({ code: 'DIFFERENCES', text: 'Review the differences between the values here and those of the other system' });
  return out;
}

/* ── The steps a batch takes by itself ────────────────────────────────────────────────────────────────────────────── */

/* Gives the draft batches that came without an Annexure the one of their course. */
async function fillAnnexures(who: By | null): Promise<number> {
  const db = database();
  const without = await rows<{ id: string }>("SELECT id FROM batches WHERE annexure_type_id IS NULL AND course_id IS NOT NULL AND status = 'DRAFT' AND deleted_at IS NULL");
  let filled = 0;
  for (const { id } of without)
    filled += await db.transaction(async (tx) => {
      const b = await one<{ course_id: string | null; start_date: string | null }>(
        "SELECT course_id, start_date FROM batches WHERE id = $1 AND annexure_type_id IS NULL AND status = 'DRAFT' AND deleted_at IS NULL FOR UPDATE",
        [id],
        tx,
      );
      const annexure = b?.course_id ? await annexureOfCourse(tx, b.course_id, b.start_date) : null;
      if (!annexure) return 0;
      await tx.query('UPDATE batches SET annexure_type_id = $2, updated_at = now() WHERE id = $1', [id, annexure]);
      await audit(tx, who, { action: 'batch.annexure_from_course', entity: 'batch', recordId: id, before: { annexure_type_id: null }, after: { annexure_type_id: annexure } });
      return 1;
    });
  return filled;
}

/*
 * Approves the drafts that have started in the other system and miss nothing, where the connection says so (auto_start); tells
 * people once of those that wait. The approval is the system's, with its reason, not that of the user who configured the course.
 */
async function approveStarted(): Promise<{ started: number; waiting: number }> {
  const db = database();
  const list = await rows<{ id: string }>(
    `SELECT b.id FROM batches b JOIN api_configurations c ON c.id = b.api_configuration_id
     WHERE c.auto_start AND b.status = 'DRAFT' AND b.deleted_at IS NULL AND b.external_started_at IS NOT NULL ORDER BY b.external_started_at`,
  );
  let started = 0;
  for (const { id } of list) {
    try {
      started += await db.transaction(async (tx) => {
        const b = await one<WaitingBatch & { external_started_at: Date; centre_name: string | null }>(
          `SELECT ${WAITING_COLUMNS}, b.external_started_at, (SELECT ce.name FROM centres ce WHERE ce.id = b.centre_id) AS centre_name FROM batches b WHERE b.id = $1 AND b.status = 'DRAFT' AND b.deleted_at IS NULL FOR UPDATE`,
          [id],
          tx,
        );
        if (!b) return 0;
        const needs = await needsOf(tx, b);
        const course = b.course_id
          ? (await one<{ name: string }>('SELECT name FROM courses WHERE id = $1', [b.course_id], tx))!.name
          : (b.external_course?.name ?? 'Unknown course');
        const about = [course, b.centre_name, b.start_date && b.end_date ? `${displayDate(b.start_date)} to ${displayDate(b.end_date)}` : null].filter(Boolean).join(', ');
        if (needs.length) {
          await notify(tx, {
            kind: 'BATCH_WAITING',
            key: `waiting:${id}`,
            title: `${b.name ?? 'A batch'} has started and waits in the lobby`,
            body: `${about}. ${needs.map((n) => n.text).join('. ')}.`,
            batchId: id,
          });
          return 0;
        }
        await tx.query("UPDATE batches SET status = 'APPROVED', approved_at = now(), approved_by = NULL, updated_at = now() WHERE id = $1", [id]);
        await audit(tx, null, {
          action: 'batch.approve',
          entity: 'batch',
          recordId: id,
          before: { status: 'DRAFT' },
          after: { status: 'APPROVED', automatic: true },
          reason: `Started in the other system on ${new Date(b.external_started_at).toISOString()}; its course is configured`,
        });
        await initializeFinancialWorkflow(tx, id, null);
        await notify(tx, {
          kind: 'BATCH_STARTED',
          key: `started:${id}`,
          title: `${b.name} has started and is ready for invoicing`,
          body: `${about}. Its milestones are planned by the Annexure of the course.`,
          batchId: id,
        });
        return 1;
      });
    } catch (err) {
      logger.error({ err, batch: id }, 'a started batch could not be taken over');
    }
  }
  return { started, waiting: list.length - started };
}

/* Starts every approved batch that was waiting for its configurations and now has them. */
async function startWaiting(who: By | null): Promise<{ started: number; waiting: number }> {
  const db = database();
  const list = await rows<{ id: string }>(
    `SELECT b.id FROM batches b WHERE b.status = 'APPROVED' AND b.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM batch_financial_snapshots s WHERE s.batch_id = b.id)`,
  );
  let started = 0;
  for (const { id } of list) if ((await db.transaction((tx) => initializeFinancialWorkflow(tx, id, who))).initialized) started += 1;
  return { started, waiting: list.length - started };
}

/* Everything above, for every batch that can go on. Safe to run at any time. */
export async function advanceBatches(who: By | null): Promise<{ annexures_filled: number; started: number; waiting: number }> {
  const annexures_filled = await fillAnnexures(who);
  const taken = await approveStarted();
  const approved = await startWaiting(who);
  return { annexures_filled, started: taken.started + approved.started, waiting: taken.waiting + approved.waiting };
}

/*
 * After a change that batches may have been waiting for (a course fee or payment terms activated, a course confirmed): at once,
 * not at the next scheduled run. The change stands whatever happens here (the scheduled job tries again). Returns what to add to
 * the answer's message.
 */
export async function followUp(who: By): Promise<string> {
  try {
    const { started } = await advanceBatches(who);
    return started ? ` ${started} waiting batch${started === 1 ? '' : 'es'} started ${started === 1 ? 'its' : 'their'} milestones.` : '';
  } catch (err) {
    logger.error({ err }, 'starting the waiting batches failed; the scheduled job tries again');
    return '';
  }
}
