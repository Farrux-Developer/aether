import type { PoolClient } from "pg";
import type { Summary } from "./protocol";

// Also invoked on sync, so timeouts do not depend on a tab remaining open.
export async function expireCalls(db: PoolClient, users: string[] | null) {
  await db.query(
    `UPDATE aether.calls c SET ended_at=now(),offer=NULL,answer=NULL,
    status=CASE WHEN status='ringing' THEN 'missed' ELSE 'failed' END
    WHERE ended_at IS NULL AND ($1::uuid[] IS NULL OR caller=ANY($1) OR callee=ANY($1)) AND (
    (status='ringing' AND created_at<=now()-interval '40 seconds') OR
    (status='connecting' AND accepted_at<=now()-interval '40 seconds') OR
    (status='active' AND least(caller_seen,callee_seen)<=now()-interval '35 seconds') OR
    NOT EXISTS(SELECT 1 FROM aether.sessions s WHERE s.id=c.caller_session AND s.expires_at>now()) OR
    (callee_session IS NOT NULL AND NOT EXISTS(SELECT 1 FROM aether.sessions s WHERE s.id=c.callee_session AND s.expires_at>now())))`,
    [users],
  );
}
export async function endRoom(db: PoolClient, room: string) {
  await db.query(
    "UPDATE aether.calls SET status='ended',ended_at=now(),offer=NULL,answer=NULL WHERE room=$1 AND ended_at IS NULL",
    [room],
  );
}
export async function summary(db: PoolClient, user: string): Promise<Summary> {
  await expireCalls(db, [user]);
  const incoming =
    (
      await db.query(
        `SELECT id,room,video,
    greatest(0,40000-extract(epoch FROM (now()-created_at))*1000)::int remaining
    FROM aether.calls WHERE callee=$1 AND status='ringing' LIMIT 1`,
        [user],
      )
    ).rows[0] ?? null;
  const recent = (
    await db.query(
      `SELECT id,room,video,status,caller=$1 AS outgoing,created_at AS time,
    coalesce(extract(epoch FROM ended_at-connected_at)::int,0) AS seconds,
    (callee=$1 AND status='missed' AND NOT missed_seen) AS unread
    FROM aether.calls WHERE (caller=$1 OR (callee=$1 AND status<>'busy')) AND ended_at IS NOT NULL
    ORDER BY created_at DESC LIMIT 25`,
      [user],
    )
  ).rows;
  return { incoming, recent };
}
