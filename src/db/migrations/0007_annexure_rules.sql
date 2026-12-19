-- What a user may configure of an Annexure besides its milestones (PRD §7.1; OPEN_QUESTIONS Q-42, domain/invoicing/rules.ts).
-- Filled with the rules and the wording that were part of the program until now, so nothing changes by itself. Batches whose
-- financial workflow has started keep the rules of their snapshot; issued invoices keep their text.
ALTER TABLE annexure_types
  ADD COLUMN rules jsonb CHECK (jsonb_typeof(rules) = 'object'),
  ADD COLUMN invoice_description text CHECK (length(btrim(invoice_description)) BETWEEN 3 AND 400);

UPDATE annexure_types SET rules = '{
    "milestone_types": { "COMMENCEMENT": ["COMMENCEMENT"], "COMPLETION_CERTIFICATION": ["COMPLETION", "CERTIFICATION"], "PLACEMENT": ["PLACEMENT"], "CUSTOM": [] },
    "first_milestone": "COMMENCEMENT", "placement_last": true }'::jsonb
WHERE workflow = 'ANNEXURE_1';

UPDATE annexure_types SET rules = '{
    "milestone_types": { "MID_COURSE": ["MID_COURSE"], "COMPLETION": ["COMPLETION"], "ASSESSMENT": ["ASSESSMENT"], "PLACEMENT": ["PLACEMENT"], "CUSTOM": [] },
    "first_milestone": null, "placement_last": true }'::jsonb
WHERE workflow = 'ANNEXURE_2';

UPDATE annexure_types SET invoice_description =
  '{PROGRAM} – {COURSE} – Batch {BATCH} – {ANNEXURE} – Milestone {MILESTONE_NO} ({MILESTONE}) – Duration {DURATION}';

ALTER TABLE annexure_types
  ALTER COLUMN rules SET NOT NULL,
  ALTER COLUMN invoice_description SET NOT NULL;
