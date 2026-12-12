CREATE TABLE ai_settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
INSERT INTO ai_settings VALUES('production_approved','false');
INSERT INTO ai_settings VALUES('budget_frozen','false');
INSERT INTO ai_settings VALUES('auto_reply_enabled','false');
INSERT INTO ai_settings VALUES('approved_provider','');
INSERT INTO ai_settings VALUES('approved_model','');
CREATE TABLE ai_jobs (
 event_id TEXT PRIMARY KEY REFERENCES events(event_id) ON DELETE CASCADE,
 page_key TEXT NOT NULL,page_id TEXT NOT NULL,workspace_id TEXT NOT NULL,
 comment_id TEXT NOT NULL,discussion_id TEXT,reply_parent_id TEXT,
 mode TEXT NOT NULL DEFAULT 'automatic',status TEXT NOT NULL DEFAULT 'queued',
 phase TEXT NOT NULL DEFAULT 'queued',attempts INTEGER NOT NULL DEFAULT 0,failures INTEGER NOT NULL DEFAULT 0,
 available_at INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
 response_id TEXT,conversation_id TEXT,reservation_id TEXT,
 reply_cipher TEXT,reply_hash TEXT,reply_comment_id TEXT,
 error_code TEXT,error_message TEXT,poll_count INTEGER NOT NULL DEFAULT 0,
 generation INTEGER NOT NULL DEFAULT 0,lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX ai_jobs_page ON ai_jobs(page_key,status,available_at,created_at);
CREATE TABLE ai_page_locks(page_key TEXT PRIMARY KEY,lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0);
CREATE TABLE ai_chapters(workspace_id TEXT NOT NULL,page_id TEXT NOT NULL,notes_hash TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(workspace_id,page_id));
CREATE TABLE ai_discussions (
 workspace_id TEXT NOT NULL,page_id TEXT NOT NULL,discussion_id TEXT NOT NULL,
 provider TEXT NOT NULL,model TEXT NOT NULL,conversation_id TEXT,
 generation INTEGER NOT NULL DEFAULT 0,turns INTEGER NOT NULL DEFAULT 0,
 history_tokens INTEGER NOT NULL DEFAULT 0,summary_cipher TEXT,
 last_event_id TEXT,last_event_ms INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL DEFAULT 'active',updated_at INTEGER NOT NULL,
 PRIMARY KEY(workspace_id,page_id,discussion_id)
);
CREATE TABLE ai_budget(bucket TEXT PRIMARY KEY,calls INTEGER NOT NULL DEFAULT 0,spent_micros INTEGER NOT NULL DEFAULT 0,reserved_micros INTEGER NOT NULL DEFAULT 0);
CREATE TABLE ai_reservations (
 id TEXT PRIMARY KEY,event_id TEXT NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
 day_bucket TEXT NOT NULL,reserved_micros INTEGER NOT NULL,charged_micros INTEGER,
 state TEXT NOT NULL DEFAULT 'reserved',input_tokens INTEGER,output_tokens INTEGER,
 created_at INTEGER NOT NULL
);
CREATE TABLE ai_replies (
 comment_id TEXT PRIMARY KEY,event_id TEXT NOT NULL UNIQUE REFERENCES events(event_id) ON DELETE CASCADE,
 discussion_id TEXT NOT NULL,created_at INTEGER NOT NULL
);
CREATE TABLE ai_test_evidence (
 event_id TEXT PRIMARY KEY REFERENCES events(event_id) ON DELETE CASCADE,
 page_id TEXT NOT NULL,discussion_id TEXT NOT NULL,
 conversation_id TEXT NOT NULL,generation INTEGER NOT NULL,
 continuity_used INTEGER NOT NULL,reply_comment_id TEXT NOT NULL,
 provider TEXT NOT NULL,model TEXT NOT NULL,created_at INTEGER NOT NULL
);
