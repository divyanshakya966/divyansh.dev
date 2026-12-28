-- Privacy hardening: clear raw client IP addresses historically stored with
-- contact inbox rows. New submissions store a one-way keyed hash instead, and
-- contact messages older than CONTACT_RETENTION_DAYS are pruned automatically.
-- Apply with: npm run db:migrate:local / npm run db:migrate:remote

UPDATE contact_messages SET ip = '' WHERE ip <> '';
