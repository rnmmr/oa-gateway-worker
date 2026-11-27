-- OA Gateway D1 schema
-- 用法：npx wrangler d1 execute oa-gateway --remote --file=./worker-schema.sql

CREATE TABLE IF NOT EXISTS oa (
  oa_id            TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  description      TEXT,
  target           TEXT NOT NULL,
  components       TEXT NOT NULL,
  status           TEXT NOT NULL,
  platform_msg_id  TEXT,
  platform_msg_ids TEXT,
  response         TEXT,
  error            TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  sent_at          TEXT,
  responded_at     TEXT,
  expires_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oa_status ON oa(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_oa_created ON oa(created_at DESC);

CREATE TABLE IF NOT EXISTS gateway_user (
  platform         TEXT NOT NULL,
  platform_user_id TEXT NOT NULL,
  gateway_user_id  TEXT NOT NULL,
  display_name     TEXT,
  avatar_url       TEXT,
  source           TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (platform, platform_user_id)
);

CREATE INDEX IF NOT EXISTS idx_gu_gateway ON gateway_user(gateway_user_id);
CREATE INDEX IF NOT EXISTS idx_gu_platform ON gateway_user(platform, updated_at DESC);