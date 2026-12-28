-- A configured batch can be given a fee of its own (OPEN_QUESTIONS Q-58, project owner, 2026-12-28): it is kept in the terms of the
-- batch's snapshot (financial.own_fee) and is no fee of the course, so such a snapshot names no course financial configuration.
-- Every row there is keeps the one it has.
ALTER TABLE batch_financial_snapshots ALTER COLUMN financial_config_id DROP NOT NULL;
