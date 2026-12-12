CREATE TABLE ai_media_assets (
 id TEXT PRIMARY KEY,event_id TEXT NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
 kind TEXT NOT NULL,plan_cipher TEXT,status TEXT NOT NULL DEFAULT 'planned',
 mime TEXT,byte_length INTEGER,sha256 TEXT,credit TEXT NOT NULL DEFAULT '',
 upload_id TEXT,upload_expires_at INTEGER,reply_comment_id TEXT,error_code TEXT,plan_hash TEXT NOT NULL,
 reservation_id TEXT,failures INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL DEFAULT 0,
 lease_until INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
);
CREATE TABLE ai_media_chunks (
 asset_id TEXT NOT NULL REFERENCES ai_media_assets(id) ON DELETE CASCADE,
 chunk_index INTEGER NOT NULL,cipher TEXT NOT NULL,PRIMARY KEY(asset_id,chunk_index)
);
CREATE TABLE ai_media_reservations (
 id TEXT PRIMARY KEY,asset_id TEXT NOT NULL REFERENCES ai_media_assets(id) ON DELETE CASCADE,
 day_bucket TEXT NOT NULL,reserved_micros INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'reserved',created_at INTEGER NOT NULL
);
CREATE INDEX ai_media_expiry ON ai_media_assets(updated_at);
