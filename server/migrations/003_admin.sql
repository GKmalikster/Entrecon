-- Admin console: settings, editable site content, first-party analytics, discount codes.
CREATE TABLE IF NOT EXISTS settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS content (
  key        text PRIMARY KEY,          -- where on the site: view + element path
  kind       text NOT NULL DEFAULT 'text',   -- text | img
  value      text NOT NULL,             -- new text (limited HTML) or image URL
  orig       text NOT NULL DEFAULT '',  -- what the element said before, to spot site changes
  page       text NOT NULL DEFAULT '',
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS content_history (
  id     bigserial PRIMARY KEY,
  key    text NOT NULL,
  kind   text NOT NULL,
  value  text,                          -- null = reverted to the original
  orig   text NOT NULL DEFAULT '',
  page   text NOT NULL DEFAULT '',
  by     uuid REFERENCES users(id) ON DELETE SET NULL,
  at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS content_history_key_idx ON content_history (key, at DESC);

CREATE TABLE IF NOT EXISTS events (
  id     bigserial PRIMARY KEY,
  at     timestamptz NOT NULL DEFAULT now(),
  sid    text NOT NULL,                 -- random visit id kept in the browser, not linked to a person unless signed in
  uid    uuid REFERENCES users(id) ON DELETE SET NULL,
  name   text NOT NULL,                 -- view | act:<name> | form:<name> | purchase | ...
  path   text NOT NULL DEFAULT '',
  props  jsonb NOT NULL DEFAULT '{}'::jsonb,
  src    text NOT NULL DEFAULT '',      -- utm_source or referring site
  med    text NOT NULL DEFAULT '',
  camp   text NOT NULL DEFAULT '',
  device text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS events_at_idx ON events (at);
CREATE INDEX IF NOT EXISTS events_name_at_idx ON events (name, at);
CREATE INDEX IF NOT EXISTS events_sid_idx ON events (sid);

CREATE TABLE IF NOT EXISTS coupons (
  code       text PRIMARY KEY,
  pct        int NOT NULL CHECK (pct BETWEEN 1 AND 100),
  label      text NOT NULL DEFAULT '',
  active     boolean NOT NULL DEFAULT true,
  max_uses   int,
  used       int NOT NULL DEFAULT 0,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO coupons (code, pct, label) VALUES ('EARLY10', 10, 'Early-bird 10%') ON CONFLICT DO NOTHING;

ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked boolean NOT NULL DEFAULT false;
