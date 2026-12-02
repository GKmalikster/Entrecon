-- Entrecon 3.0 — initial schema
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email            text NOT NULL UNIQUE,            -- always stored lower-case
  mobile           text,
  name             text NOT NULL DEFAULT '',
  email_verified   boolean NOT NULL DEFAULT false,
  mobile_verified  boolean NOT NULL DEFAULT false,
  is_admin         boolean NOT NULL DEFAULT false,
  is_staff         boolean NOT NULL DEFAULT false,  -- can scan passes at the door
  ref_code         text UNIQUE,                     -- ENT-NAME-1234 referral code
  via              text NOT NULL DEFAULT 'email',
  account          jsonb NOT NULL DEFAULT '{}'::jsonb,   -- onboarding state, settings, team list, etc.
  workspace        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- personal journey: profile, decks, saved sessions, ...
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_mobile_idx ON users (mobile);

CREATE TABLE roles (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('member','startup','investor','incubator','partner','expert')),
  status      text NOT NULL DEFAULT 'incomplete' CHECK (status IN ('incomplete','pending','info','verified','rejected')),
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  note        text,            -- reviewer note shown to the user
  reply       text,            -- user's answer to a request for more info
  org_owner   uuid REFERENCES users(id) ON DELETE SET NULL,  -- set when the user joined someone else's startup
  access      text,            -- 'admin' | 'member' inside that startup
  reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role)
);
CREATE INDEX roles_status_idx ON roles (status);

CREATE TABLE otps (
  id         bigserial PRIMARY KEY,
  channel    text NOT NULL,           -- email | sms
  target     text NOT NULL,           -- email address or mobile number
  purpose    text NOT NULL,           -- login | mobile | change_email | recover
  user_id    uuid REFERENCES users(id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  tries      int  NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otps_target_idx ON otps (target, purpose, created_at DESC);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verified   boolean NOT NULL DEFAULT true,   -- false for a guest checkout session
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen  timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE counters (name text PRIMARY KEY, value bigint NOT NULL);

CREATE TABLE orders (
  id                text PRIMARY KEY,          -- EC3-XXXXXX / UPG-... / GIFT-...
  user_id           uuid REFERENCES users(id) ON DELETE SET NULL,
  kind              text NOT NULL,             -- cart | upgrade | comp | application | bank
  status            text NOT NULL,             -- created | paid | pending | application | failed | cancelled | refunded
  tier              text,
  qty               int NOT NULL DEFAULT 1,
  amount_paise      bigint NOT NULL DEFAULT 0,
  pricing           jsonb NOT NULL DEFAULT '{}'::jsonb,  -- server price breakdown
  payload           jsonb NOT NULL DEFAULT '{}'::jsonb,  -- cart as sent by the browser
  doc               jsonb NOT NULL DEFAULT '{}'::jsonb,  -- order as shown in My Entrecon
  buyer_email       text,
  razorpay_order_id text UNIQUE,
  payment_id        text,
  method            text,
  invoice_no        text UNIQUE,
  paid_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_user_idx ON orders (user_id);
CREATE INDEX orders_buyer_idx ON orders (buyer_email);

CREATE TABLE passes (
  id              text PRIMARY KEY,           -- <order id>-<n>
  order_id        text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  n               int NOT NULL DEFAULT 1,
  tier            text NOT NULL,
  ext             boolean NOT NULL DEFAULT false,
  name            text NOT NULL DEFAULT '',
  email           text NOT NULL DEFAULT '',
  holder_id       uuid REFERENCES users(id) ON DELETE SET NULL,   -- set when someone claims a gifted pass
  status          text NOT NULL,              -- reserved | review | active | cancelled
  qr_nonce        text NOT NULL DEFAULT encode(gen_random_bytes(6), 'hex'),
  checked_in_at   timestamptz,
  checked_in_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  log             jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX passes_order_idx ON passes (order_id);
CREATE INDEX passes_email_idx ON passes (lower(email));

CREATE TABLE refunds (
  id                 text PRIMARY KEY,
  order_id           text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  pass_id            text,
  amount_paise       bigint NOT NULL,
  pct                int NOT NULL,
  status             text NOT NULL,   -- requested | processed | failed
  razorpay_refund_id text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE team_members (
  owner_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      text NOT NULL,
  role       text NOT NULL DEFAULT 'member',
  joined_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, email)
);
CREATE INDEX team_email_idx ON team_members (email);

CREATE TABLE meeting_requests (
  id           text PRIMARY KEY,
  investor_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owner_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,   -- startup account
  startup_name text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT 'requested',   -- requested | accepted | declined
  slot         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  answered_at  timestamptz,
  UNIQUE (investor_id, owner_id)
);

CREATE TABLE notifications (
  id         text PRIMARY KEY,
  email      text NOT NULL,          -- by email so people who haven't signed up yet still get them
  text       text NOT NULL,
  tab        text NOT NULL DEFAULT '',
  read       boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_email_idx ON notifications (email, created_at DESC);

CREATE TABLE claims (
  id          text PRIMARY KEY,
  email       text NOT NULL,
  name        text NOT NULL DEFAULT '',
  tier        text NOT NULL,
  from_label  text NOT NULL DEFAULT '',
  from_user   uuid REFERENCES users(id) ON DELETE SET NULL,
  pass_id     text,                     -- a bought pass assigned to this email, or null for a complimentary pass
  status      text NOT NULL DEFAULT 'open',   -- open | claimed | revoked
  order_id    text,                     -- order created on claim
  created_at  timestamptz NOT NULL DEFAULT now(),
  claimed_at  timestamptz
);
CREATE INDEX claims_email_idx ON claims (email, status);

CREATE TABLE links (
  id            text PRIMARY KEY,
  incubator_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org           text NOT NULL,
  startup_name  text NOT NULL,
  startup_email text NOT NULL,
  status        text NOT NULL DEFAULT 'requested',  -- requested | linked | declined
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE files (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL,          -- deck | logo
  name       text NOT NULL,
  mime       text NOT NULL,
  size       bigint NOT NULL,
  path       text NOT NULL,
  shared     boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit (
  id      bigserial PRIMARY KEY,
  user_id uuid,
  action  text NOT NULL,
  detail  jsonb NOT NULL DEFAULT '{}'::jsonb,
  at      timestamptz NOT NULL DEFAULT now()
);
