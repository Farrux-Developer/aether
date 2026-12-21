-- A reservation is owned by a sender and one idempotent DM. Only committed
-- rows (seq IS NOT NULL) may be read by the other member of a conversation.
CREATE TABLE aether.voice (
  sender uuid NOT NULL REFERENCES aether.users,
  client_id uuid NOT NULL,
  room uuid NOT NULL REFERENCES aether.rooms,
  object_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  digest text NOT NULL CHECK (length(digest)=43),
  bytes integer NOT NULL CHECK (bytes BETWEEN 8016 AND 1920016),
  remote boolean NOT NULL,
  ciphertext bytea,
  ready boolean NOT NULL DEFAULT false,
  seq integer,
  touched timestamptz NOT NULL DEFAULT now(),
  cleaning boolean NOT NULL DEFAULT false,
  PRIMARY KEY (sender,client_id),
  UNIQUE (room,seq),
  FOREIGN KEY (room,seq) REFERENCES aether.messages(room,seq),
  CHECK (seq IS NULL OR (ready AND NOT cleaning)),
  CHECK ((ciphertext IS NULL AND (remote OR NOT ready)) OR
    (NOT remote AND ciphertext IS NOT NULL AND octet_length(ciphertext)=bytes))
);
CREATE INDEX pending_voice ON aether.voice(touched) WHERE seq IS NULL;
