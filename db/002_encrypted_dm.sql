-- Retain public keys after logout to verify signatures on old ciphertexts.
CREATE TABLE aether.device_keys (
  id text PRIMARY KEY CHECK (length(id)=43),
  owner uuid NOT NULL REFERENCES aether.users,
  session_id uuid UNIQUE REFERENCES aether.sessions ON DELETE SET NULL,
  public_key jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner, id)
);
CREATE INDEX live_keys ON aether.device_keys(owner) WHERE session_id IS NOT NULL;

ALTER TABLE aether.messages DROP CONSTRAINT messages_body_check,
  ADD COLUMN sender_key text,
  ADD CONSTRAINT author_key FOREIGN KEY(sender,sender_key) REFERENCES aether.device_keys(owner,id),
  ADD CONSTRAINT message_format CHECK (
    (version=1 AND sender_key IS NULL AND char_length(body) BETWEEN 1 AND 2000) OR
    (version=2 AND sender_key IS NOT NULL AND octet_length(body) BETWEEN 1 AND 36000)
  );
-- Preserve v1 DMs already written, but forbid new plaintext DMs, even from
-- an old application instance during a rolling deployment.
ALTER TABLE aether.messages ADD CONSTRAINT require_encrypted_dm CHECK (
  (room='00000000-0000-4000-8000-000000000000') = (version=1)
) NOT VALID;
