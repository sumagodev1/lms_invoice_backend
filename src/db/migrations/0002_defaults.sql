-- Reference data the module starts with. Everything here can be changed on screen afterwards.

-- ── Annexure types (PRD §1.1) ───────────────────────────────────────────────────────────────────────────────────────
INSERT INTO annexure_types (code, name, description, workflow) VALUES
  ('ANNEXURE_1', 'Annexure 1', 'Three milestones: training commencement, course completion & certification, job / placement.', 'ANNEXURE_1'),
  ('ANNEXURE_2', 'Annexure 2', 'Four milestones: mid-course, course completion, assessment, job / placement.', 'ANNEXURE_2');

-- ── Default roles (PRD §3.2, matrix §3.5). The Super Admin role has every permission by being is_super. ──────────────
INSERT INTO roles (name, description, is_super) VALUES
  ('Super Admin', 'Every permission. Manages users, roles and configuration.', true),
  ('Invoicing Admin', 'Batches, verifications, POs, invoices including cancellation, payments and reports.', false),
  ('Invoicing User', 'Generates POs and invoices, updates invoice quantities, records payments.', false),
  ('Payment Management User', 'Records payments and views payment history.', false),
  ('Higher Authority / Management', 'View-only access to the dashboards, reports and history.', false);

INSERT INTO role_permissions (role_id, permission)
SELECT r.id, p FROM roles r, unnest(ARRAY[
  'invoicing_dashboard.view',
  'batches.view', 'batches.create', 'batches.edit', 'batches.delete', 'batches.approve', 'batches.cancel', 'batches.view_history',
  'masters.view', 'masters.create', 'masters.edit',
  'financial_config.view', 'annexure_config.view', 'milestone_config.view',
  'verifications.view', 'verifications.create', 'verifications.approve', 'verifications.reject', 'verifications.mark_not_eligible',
  'po_templates.view',
  'purchase_orders.view', 'purchase_orders.generate', 'purchase_orders.download', 'purchase_orders.cancel',
  'invoices.view', 'invoices.generate', 'invoices.download', 'invoices.update_quantity', 'invoices.cancel', 'invoices.view_history',
  'payments.view', 'payments.add', 'payments.edit', 'payments.view_history',
  'reports.view', 'reports.export',
  'api_config.view', 'api_config.sync',
  'settings.view', 'audit.view'
]) AS p WHERE r.name = 'Invoicing Admin';

INSERT INTO role_permissions (role_id, permission)
SELECT r.id, p FROM roles r, unnest(ARRAY[
  'invoicing_dashboard.view',
  'batches.view', 'masters.view',
  'verifications.view', 'verifications.create',
  'purchase_orders.view', 'purchase_orders.generate', 'purchase_orders.download',
  'invoices.view', 'invoices.generate', 'invoices.download', 'invoices.update_quantity', 'invoices.view_history',
  'payments.view', 'payments.add', 'payments.view_history',
  'reports.view'
]) AS p WHERE r.name = 'Invoicing User';

INSERT INTO role_permissions (role_id, permission)
SELECT r.id, p FROM roles r, unnest(ARRAY[
  'invoicing_dashboard.view',
  'batches.view',
  'invoices.view', 'invoices.download',
  'payments.view', 'payments.add', 'payments.view_history',
  'reports.view'
]) AS p WHERE r.name = 'Payment Management User';

INSERT INTO role_permissions (role_id, permission)
SELECT r.id, p FROM roles r, unnest(ARRAY[
  'invoicing_dashboard.view',
  'management_dashboard.view', 'management_dashboard.view_summary', 'management_dashboard.view_batches',
  'management_dashboard.view_programs', 'management_dashboard.view_payments', 'management_dashboard.view_quantities',
  'management_dashboard.view_receivables', 'management_dashboard.view_outstanding',
  'batches.view', 'masters.view',
  'financial_config.view', 'annexure_config.view', 'milestone_config.view',
  'po_templates.view',
  'invoices.view', 'invoices.download', 'invoices.view_history',
  'payments.view', 'payments.view_history',
  'reports.view', 'reports.export'
]) AS p WHERE r.name = 'Higher Authority / Management';

-- ── Settings (defaults of docs/OPEN_QUESTIONS.md) ───────────────────────────────────────────────────────────────────
INSERT INTO settings (key, value) VALUES
  ('upcoming_window_days', '30'),                         -- Q-5
  ('payment_terms_days', '30'),                           -- Q-19
  ('invoice_quantity_default', '"APPROVED_ELSE_ORIGINAL"'); -- Q-1: or "ORIGINAL"

-- ── Default milestone configurations (PRD §6.2, §6.3), effective from the MoU date of the Annexure-I bid (13/11/2026) ─
INSERT INTO milestone_config_sets (annexure_type_id, name, version, effective_from, status, activated_at, notes)
SELECT id, 'Annexure 1 default (50 / 40 / 10)', 1, DATE '2026-11-13', 'ACTIVE', now(),
       'PRD v3.0 §6.2 and the Annexure-I financial bid: 50% commencement, 40% completion, 10% placement (≥ 75%).'
FROM annexure_types WHERE code = 'ANNEXURE_1';

INSERT INTO milestone_config_sets (annexure_type_id, name, version, effective_from, status, activated_at, notes)
SELECT id, 'Annexure 2 default (40 / 30 / 20 / 10)', 1, DATE '2026-11-13', 'ACTIVE', now(),
       'PRD v3.0 §6.3. Placement threshold 75% from clause 5 of the Annexure-II bid (OPEN_QUESTIONS Q-14).'
FROM annexure_types WHERE code = 'ANNEXURE_2';

INSERT INTO milestone_config_items (set_id, sequence, code, name, description, percentage, eligibility_type,
  eligibility_condition, date_method, date_value, required_verifications, required_documents, placement_threshold)
SELECT s.id, v.sequence, v.code, v.name, v.description, v.percentage, v.eligibility_type, v.eligibility_condition,
       v.date_method, v.date_value, v.required_verifications::jsonb, v.required_documents::jsonb, v.placement_threshold
FROM milestone_config_sets s
JOIN annexure_types t ON t.id = s.annexure_type_id AND t.code = 'ANNEXURE_1'
CROSS JOIN (VALUES
  (1, 'M1', 'Training Commencement', 'Payment on commencement of the training programme.', 50.00, 'COMMENCEMENT',
   'Batch approved; training has commenced; commencement verified.', 'START_DATE', NULL::numeric,
   '["COMMENCEMENT"]', '[]', NULL::numeric),
  (2, 'M2', 'Course Completion & Certification', 'Payment on completion of the training programme and certification.', 40.00,
   'COMPLETION_CERTIFICATION', 'Training completion recorded; certification completed; both verified.', 'END_DATE', NULL,
   '["COMPLETION","CERTIFICATION"]', '[]', NULL),
  (3, 'M3', 'Job / Placement', 'Payment on completion of placement.', 10.00, 'PLACEMENT',
   'At least the threshold % of successful candidates employed or self-employed; placement verified and approved.',
   'DAYS_FROM_END', 90, '["PLACEMENT"]', '[{"code":"PLACEMENT_EVIDENCE","label":"Placement evidence"}]', 75.00)
) AS v (sequence, code, name, description, percentage, eligibility_type, eligibility_condition, date_method, date_value,
        required_verifications, required_documents, placement_threshold);

INSERT INTO milestone_config_items (set_id, sequence, code, name, description, percentage, eligibility_type,
  eligibility_condition, date_method, date_value, required_verifications, required_documents, placement_threshold)
SELECT s.id, v.sequence, v.code, v.name, v.description, v.percentage, v.eligibility_type, v.eligibility_condition,
       v.date_method, v.date_value, v.required_verifications::jsonb, v.required_documents::jsonb, v.placement_threshold
FROM milestone_config_sets s
JOIN annexure_types t ON t.id = s.annexure_type_id AND t.code = 'ANNEXURE_2'
CROSS JOIN (VALUES
  (1, 'M1', 'Mid-Course', 'Payment at mid-course.', 40.00, 'MID_COURSE',
   'Course duration known; the mid-course point (50% of the duration) reached; mid-course verified.', 'PERCENT_OF_DURATION',
   50::numeric, '["MID_COURSE"]', '[]', NULL::numeric),
  (2, 'M2', 'Course Completion', 'Payment on completion of training.', 30.00, 'COMPLETION',
   'Course completion recorded and verified.', 'END_DATE', NULL, '["COMPLETION"]', '[]', NULL),
  (3, 'M3', 'Assessment', 'Payment on completion of assessment.', 20.00, 'ASSESSMENT',
   'Assessment completed, recorded and verified.', 'END_DATE', NULL, '["ASSESSMENT"]', '[]', NULL),
  (4, 'M4', 'Job / Placement', 'Payment on completion of placement.', 10.00, 'PLACEMENT',
   'At least the threshold % of successful candidates employed or self-employed; placement verified and approved.',
   'DAYS_FROM_END', 90, '["PLACEMENT"]', '[{"code":"PLACEMENT_EVIDENCE","label":"Placement evidence"}]', 75.00)
) AS v (sequence, code, name, description, percentage, eligibility_type, eligibility_condition, date_method, date_value,
        required_verifications, required_documents, placement_threshold);
