ALTER TABLE ai_jobs ADD COLUMN profile_key TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_discussions ADD COLUMN profile_key TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_test_evidence ADD COLUMN profile_key TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_reservations ADD COLUMN input_rate REAL NOT NULL DEFAULT 1;
ALTER TABLE ai_reservations ADD COLUMN output_rate REAL NOT NULL DEFAULT 4;
INSERT INTO ai_settings(key,value) VALUES('approved_profile','');
-- A changed backend or protocol needs its own real two-turn acceptance evidence.
UPDATE ai_settings SET value='false' WHERE key IN ('production_approved','auto_reply_enabled');
