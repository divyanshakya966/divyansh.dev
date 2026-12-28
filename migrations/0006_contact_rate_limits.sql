-- Persistent contact form throttling: per-IP request timestamps in D1 so
-- limits survive Worker isolate recycling and are shared across the edge.
-- Apply with: npm run db:migrate:local / npm run db:migrate:remote

CREATE TABLE IF NOT EXISTS contact_rate_limits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contact_rate_limits_bucket
  ON contact_rate_limits(bucket, created_at);
