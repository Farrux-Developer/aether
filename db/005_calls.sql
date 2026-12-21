-- One row per attempt. Only a live call retains signed SDP.
CREATE TABLE aether.calls (
 id uuid PRIMARY KEY,
 room uuid NOT NULL REFERENCES aether.rooms,
 caller uuid NOT NULL REFERENCES aether.users,
 callee uuid NOT NULL REFERENCES aether.users,
 video boolean NOT NULL,
 status text NOT NULL CHECK(status IN ('ringing','connecting','active','ended','declined','missed','failed','busy')),
 caller_session uuid NOT NULL,
 caller_tab uuid NOT NULL,
 callee_session uuid,
 callee_tab uuid,
 offer text, answer text,
 revision int NOT NULL DEFAULT 1,
 restart boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 accepted_at timestamptz, connected_at timestamptz, ended_at timestamptz,
 caller_ready boolean NOT NULL DEFAULT false,
 callee_ready boolean NOT NULL DEFAULT false,
 caller_seen timestamptz NOT NULL DEFAULT now(),
 callee_seen timestamptz NOT NULL DEFAULT now(),
 missed_seen boolean NOT NULL DEFAULT false,
 CHECK(caller<>callee),
 CHECK ((status IN ('ringing','connecting','active'))=(ended_at IS NULL)),
 CHECK (ended_at IS NULL OR (offer IS NULL AND answer IS NULL))
);
CREATE INDEX calls_out ON aether.calls(caller,created_at DESC);
CREATE INDEX calls_in ON aether.calls(callee,created_at DESC);
CREATE INDEX calls_live ON aether.calls(room) WHERE ended_at IS NULL;
CREATE VIEW aether.call_metrics AS
 SELECT created_at::date AS day, video, count(*) AS attempts,
 count(connected_at) AS connected, round(100.0*count(connected_at)/count(*),1) AS success_pct,
 round(avg(extract(epoch FROM (connected_at-created_at))*1000)) AS setup_ms,
 round(avg(extract(epoch FROM (connected_at-accepted_at))*1000)) AS after_answer_ms
 FROM aether.calls WHERE ended_at IS NOT NULL GROUP BY 1,2;
-- Retire queued signals from older builds. New clients negotiate by call ID.
DELETE FROM aether.signals;
