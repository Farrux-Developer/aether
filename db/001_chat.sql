-- Kept outside the public schema exposed by PostgREST.
CREATE SCHEMA IF NOT EXISTS aether;
REVOKE ALL ON SCHEMA aether FROM PUBLIC;

CREATE TABLE aether.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_]{3,32}$'),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE aether.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES aether.users ON DELETE CASCADE,
  token_hash text UNIQUE NOT NULL,
  device text NOT NULL,
  last_seen timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '14 days'
);
CREATE INDEX sessions_user ON aether.sessions(user_id);
CREATE INDEX sessions_seen ON aether.sessions(last_seen);
CREATE INDEX sessions_expiry ON aether.sessions(expires_at);
CREATE TABLE aether.limits (
  key text PRIMARY KEY, hits integer NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX limits_expiry ON aether.limits(expires_at);
CREATE TABLE aether.blocks (
  owner uuid REFERENCES aether.users ON DELETE CASCADE,
  peer uuid REFERENCES aether.users ON DELETE CASCADE,
  PRIMARY KEY (owner, peer), CHECK (owner <> peer)
);
CREATE INDEX blocks_peer ON aether.blocks(peer);
-- A DM has exactly two immutable members, sorted to prevent duplicate rooms.
CREATE TABLE aether.rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  a uuid REFERENCES aether.users, b uuid REFERENCES aether.users,
  last_seq integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(a,b),
  CHECK ((id='00000000-0000-4000-8000-000000000000' AND a IS NULL AND b IS NULL)
      OR (id<>'00000000-0000-4000-8000-000000000000' AND a IS NOT NULL AND b IS NOT NULL AND a < b))
);
CREATE INDEX room_member_b ON aether.rooms(b);
INSERT INTO aether.rooms(id) VALUES ('00000000-0000-4000-8000-000000000000');
CREATE TABLE aether.messages (
  room uuid NOT NULL REFERENCES aether.rooms,
  seq integer NOT NULL,
  sender uuid NOT NULL REFERENCES aether.users,
  client_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  version smallint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (room,seq), UNIQUE (sender,client_id)
);
CREATE TABLE aether.receipts (
  room uuid REFERENCES aether.rooms, user_id uuid REFERENCES aether.users,
  delivered integer NOT NULL DEFAULT 0, seen integer NOT NULL DEFAULT 0,
  PRIMARY KEY (room,user_id), CHECK (seen <= delivered)
);
CREATE TABLE aether.signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender uuid NOT NULL REFERENCES aether.users,
  recipient uuid NOT NULL REFERENCES aether.sessions ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('offer','answer','candidate','bye')),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '45 seconds'
);
CREATE INDEX signals_session ON aether.signals(recipient,created_at);
CREATE INDEX signals_expiry ON aether.signals(expires_at);
