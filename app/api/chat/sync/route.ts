import { summary } from "@/lib/rtc/registry";
import { directory } from "@/lib/chat/directory";
import { z } from "zod";
import { cursor, listRooms, membership, page } from "@/lib/chat/rooms";
import {
  input,
  protectedRoute,
  transaction,
  notify,
  Failure,
  limit,
} from "@/lib/chat/server";

export const POST = protectedRoute(async (req, user) => {
  const data = await input(
    req,
    z
      .object({
        room: z.uuid(),
        after: cursor.optional(),
        before: cursor.optional(),
        read: z.boolean().default(false),
        ack: z.array(z.uuid()).max(100).default([]),
      })
      .strict(),
  );
  await limit("sync:" + user.id, 360);
  return Response.json(
    await transaction(async (db) => {
      const { peer, latest } = await membership(db, data.room, user.id);
      if (data.before !== undefined)
        return page(db, data.room, { before: data.before });
      if (data.after !== undefined && data.after > latest)
        throw new Failure(400, "Некорректная позиция");
      await db.query(
        "UPDATE aether.sessions SET last_seen=now() WHERE id=$1 AND last_seen<now()-interval '10 seconds'",
        [user.sessionId],
      );
      if (data.after) {
        // Acknowledge only the highest sequence already received by this client.
        const receipt = await db.query(
          `INSERT INTO aether.receipts AS r(room,user_id,delivered,seen) VALUES($1,$2,$3,$4)
     ON CONFLICT (room,user_id) DO UPDATE SET delivered=greatest(r.delivered,excluded.delivered), seen=greatest(r.seen,excluded.seen)
     WHERE r.delivered<excluded.delivered OR r.seen<excluded.seen`,
          [data.room, user.id, data.after, data.read ? data.after : 0],
        );
        if (peer && receipt.rowCount) await notify(db, peer);
      }
      const online = (
        await db.query(
          `SELECT DISTINCT u.id,u.username FROM aether.sessions s JOIN aether.users u ON u.id=s.user_id
   WHERE s.last_seen>now()-interval '45 seconds' AND s.expires_at>now() AND u.id<>$1
   AND NOT EXISTS (SELECT 1 FROM aether.blocks WHERE (owner=$1 AND peer=u.id) OR (owner=u.id AND peer=$1))
   ORDER BY u.username LIMIT 100`,
          [user.id],
        )
      ).rows;
      return {
        keys: peer
          ? (await directory(db, user.id, peer)).map((d) => d.key)
          : [],
        rooms: await listRooms(db, user.id),
        online,
        calls: await summary(db, user.id),
        signals: [],
        ...(await page(db, data.room, { after: data.after })),
      };
    }),
  );
});
