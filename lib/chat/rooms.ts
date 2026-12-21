import type { PoolClient } from "pg";
import { z } from "zod";
import { Failure } from "./server";
import { GLOBAL, type Message, type Room } from "./types";

export const cursor = z.int().min(0).max(2147483647);
export async function membership(
  db: PoolClient,
  id: string,
  user: string,
  lock = false,
) {
  const { rows } = await db.query<{ peer: string | null; latest: number }>(
    `
 SELECT CASE WHEN a=$2 THEN b ELSE a END peer,last_seq latest
 FROM aether.rooms WHERE id=$1 AND (a=$2 OR b=$2 OR id=$3) ${lock ? "FOR UPDATE" : ""}`,
    [id, user, GLOBAL],
  );
  if (!rows[0]) throw new Failure(404, "Диалог недоступен");
  return rows[0];
}
export async function isBlocked(db: PoolClient, user: string, peer: string) {
  return (
    (
      await db.query(
        "SELECT 1 FROM aether.blocks WHERE (owner=$1 AND peer=$2) OR (owner=$2 AND peer=$1)",
        [user, peer],
      )
    ).rows.length > 0
  );
}

export async function listRooms(db: PoolClient, user: string) {
  return (
    await db.query<Room>(
      `
 SELECT r.id,p.id peer,EXISTS(SELECT 1 FROM aether.push_mutes WHERE owner=$1 AND room=r.id) muted,COALESCE(p.username,'Общий чат') AS name,r.last_seq latest,
 COALESCE(theirs.delivered,0) delivered,COALESCE(theirs.seen,0) seen,
 (SELECT count(*)::int FROM aether.messages m WHERE m.room=r.id AND m.seq>COALESCE(mine.seen,0) AND sender<>$1) unread,
 own.owner IS NOT NULL blocked, (own.owner IS NOT NULL OR other.owner IS NOT NULL) unavailable
 FROM aether.rooms r
 LEFT JOIN aether.users p ON p.id=CASE WHEN r.a=$1 THEN r.b ELSE r.a END
 LEFT JOIN aether.blocks own ON own.owner=$1 AND own.peer=p.id
 LEFT JOIN aether.blocks other ON other.owner=p.id AND other.peer=$1
 LEFT JOIN aether.receipts mine ON mine.room=r.id AND mine.user_id=$1
 LEFT JOIN aether.receipts theirs ON theirs.room=r.id AND theirs.user_id=p.id
 WHERE r.id=$2 OR r.a=$1 OR r.b=$1
 ORDER BY (r.id=$2) DESC,r.updated_at DESC`,
      [user, GLOBAL],
    )
  ).rows;
}

export async function page(
  db: PoolClient,
  room: string,
  options: { before?: number; after?: number },
) {
  const forward = options.after !== undefined;
  const { rows } = await db.query<Message>(
    `SELECT m.seq,m.sender,u.username,m.body,m.version,v.digest AS voice,k.public_key AS author,m.client_id AS "clientId",m.created_at AS time
 FROM aether.messages m JOIN aether.users u ON u.id=m.sender LEFT JOIN aether.device_keys k ON k.id=m.sender_key
 LEFT JOIN aether.voice v ON v.room=m.room AND v.seq=m.seq
 WHERE m.room=$1 AND m.seq ${forward ? ">" : "<"} $2 ORDER BY m.seq ${forward ? "ASC" : "DESC"} LIMIT 51`,
    [room, options.after ?? options.before ?? 2147483647],
  );
  const messages = rows.slice(0, 50);
  return {
    messages: forward ? messages : messages.reverse(),
    more: rows.length > 50,
  };
}
