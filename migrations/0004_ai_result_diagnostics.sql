ALTER TABLE ai_jobs ADD COLUMN continuity_used INTEGER NOT NULL DEFAULT 0;
CREATE TABLE ai_generation_results (
 event_id TEXT NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
 response_id TEXT NOT NULL,status TEXT NOT NULL,diagnostic_code TEXT,profile_key TEXT NOT NULL,
 output_cipher TEXT,input_tokens INTEGER,output_tokens INTEGER,created_at INTEGER NOT NULL,
 PRIMARY KEY(event_id,response_id)
);
