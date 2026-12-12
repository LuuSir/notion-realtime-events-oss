CREATE TABLE events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  occurred_at_ms INTEGER NOT NULL,
  received_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received',
  error_message TEXT,
  error_code TEXT,
  page_id TEXT,
  comment_id TEXT,
  discussion_id TEXT,
  subscription_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  authors_json TEXT NOT NULL,
  parent_id TEXT,
  parent_type TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  delivery_count INTEGER NOT NULL DEFAULT 1,
  lease_token TEXT,
  lease_until INTEGER,
  next_retry_at INTEGER,
  completed_at TEXT
);
CREATE INDEX events_recent ON events(received_at DESC, event_id DESC);
CREATE INDEX events_status ON events(status, received_at DESC);
CREATE TABLE resource_state (
  resource_key TEXT PRIMARY KEY,
  last_event_ms INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE deliveries (
  event_id TEXT NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
  adapter TEXT NOT NULL,
  delivered_at TEXT NOT NULL,
  PRIMARY KEY(event_id, adapter)
);
CREATE TABLE bootstrap (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  nonce_hash TEXT,
  expires_at INTEGER NOT NULL DEFAULT 0,
  encrypted_token TEXT,
  closed INTEGER NOT NULL DEFAULT 1
);
INSERT INTO bootstrap(singleton) VALUES(1);
