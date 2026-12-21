-- The tax invoice in the format of the client's sample (2026-12-21): the order that engages the seller, kept with the client it
-- was given by, and the date of the client's order for a batch. Both may stay empty, so every row there is stays valid.
ALTER TABLE clients ADD COLUMN engagement_order text CHECK (length(engagement_order) <= 200);
ALTER TABLE batches ADD COLUMN client_po_date date;
