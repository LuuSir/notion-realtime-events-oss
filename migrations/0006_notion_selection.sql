CREATE TABLE IF NOT EXISTS notion_mcp_auth (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 client_id TEXT, status TEXT NOT NULL DEFAULT 'disconnected',
 token_cipher TEXT, expires_at INTEGER NOT NULL DEFAULT 0,
 verifier_cipher TEXT, state_hash TEXT, pending_until INTEGER NOT NULL DEFAULT 0,
 error_code TEXT, updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO notion_mcp_auth(singleton) VALUES(1);
