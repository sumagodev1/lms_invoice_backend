-- What GST asks of a tax invoice (CGST Rule 46; OPEN_QUESTIONS Q-10, Q-41). Issued invoices are not changed.

-- The accounting code for services (SAC) of a course, when it differs from the one for all courses in the settings.
ALTER TABLE courses ADD COLUMN sac_code text CHECK (sac_code ~ '^99[0-9]{2,4}$');

INSERT INTO settings (key, value) VALUES ('invoice_sac_code', 'null') ON CONFLICT (key) DO NOTHING;

-- The first default made numbers of 23 characters; 16 is the most allowed. A format someone chose is left as it is.
UPDATE settings SET value = '"INV/{FY}/{SEQ:4}"', updated_at = now()
WHERE key = 'invoice_number_format' AND value = '"SARTHI/INV/{FY}/{SEQ:4}"'::jsonb;
