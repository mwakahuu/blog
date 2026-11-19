CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_normalized TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX user_sessions_user_expiry ON user_sessions(user_id, expires_at);
CREATE INDEX user_sessions_expiry ON user_sessions(expires_at);

ALTER TABLE payments ADD COLUMN user_id TEXT REFERENCES users(id);
ALTER TABLE payments ADD COLUMN phone_number TEXT;
ALTER TABLE payments ADD COLUMN provider_status TEXT;
ALTER TABLE entitlements ADD COLUMN user_id TEXT REFERENCES users(id);

CREATE INDEX payments_user_status ON payments(user_id, status, created_at);
CREATE INDEX entitlements_user_status_expiry ON entitlements(user_id, status, expires_at);

CREATE TABLE payment_events (
  event_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  transaction_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  processed_at INTEGER NOT NULL
);

CREATE INDEX payment_events_payment ON payment_events(payment_id, processed_at);
