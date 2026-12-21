CREATE TABLE aether.push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL UNIQUE REFERENCES aether.sessions ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE CHECK (octet_length(endpoint) <= 2048),
  p256dh text NOT NULL,
  auth text NOT NULL,
  vapid text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE aether.push_mutes (
  owner uuid REFERENCES aether.users ON DELETE CASCADE,
  room uuid REFERENCES aether.rooms ON DELETE CASCADE,
  PRIMARY KEY (owner,room)
);

-- No message bodies, signing keys, or user names in the delivery queue.
CREATE TABLE aether.push_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription uuid NOT NULL REFERENCES aether.push_subscriptions ON DELETE CASCADE,
  room uuid NOT NULL,
  seq integer NOT NULL,
  FOREIGN KEY (room,seq) REFERENCES aether.messages(room,seq) ON DELETE CASCADE,
  UNIQUE (subscription,room,seq),
  attempts integer NOT NULL DEFAULT 0,
  due timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour'
);
CREATE INDEX push_ready ON aether.push_jobs(due);
CREATE INDEX push_conversation ON aether.push_jobs(room);
