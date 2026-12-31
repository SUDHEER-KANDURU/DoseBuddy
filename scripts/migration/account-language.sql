-- Additive preference only. Does not alter medical records or scheduling.
ALTER TABLE users ADD COLUMN language_code VARCHAR(16) NOT NULL DEFAULT 'en';
