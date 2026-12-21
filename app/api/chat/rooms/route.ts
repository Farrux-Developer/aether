import { endRoom } from "@/lib/rtc/registry";
import { z } from "zod";
import {
  Failure,
  input,
  limit,
  notify,
  protectedRoute,
  transaction,
} from "@/lib/chat/server";
import { isBlocked, membership } from "@/lib/chat/rooms";

export const POST = protectedRoute(async (req, user) => {
  const body = await input(
    req,
    z.discriminatedUnion("action", [
      z.object({
        action: z.literal("open"),
        username: z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-z0-9_]{3,32}$/),
      }),
      z.object({
        action: z.literal("block"),
        room: z.uuid(),
        blocked: z.boolean(),
      }),
    ]),
  );
  await limit("rooms:" + user.id, 30);
  return Response.json(
    await transaction(async (db) => {
      if (body.action === "open") {
        const peer = (
          await db.query(
            "SELECT id FROM aether.users WHERE username=$1 AND id<>$2",
            [body.username, user.id],
          )
        ).rows[0]?.id;
        if (!peer || (await isBlocked(db, user.id, peer)))
          throw new Failure(404, "Пользователь недоступен");
        const pair = [user.id, peer].sort();
        await db.query(
          "INSERT INTO aether.rooms(a,b) VALUES($1,$2) ON CONFLICT DO NOTHING",
          pair,
        );
        return (
          await db.query(
            "SELECT id FROM aether.rooms WHERE a=$1 AND b=$2",
            pair,
          )
        ).rows[0];
      }
      const { peer } = await membership(db, body.room, user.id, true);
      if (!peer) throw new Failure(400, "Нельзя заблокировать общий чат");
      if (body.blocked) {
        await db.query("DELETE FROM aether.push_jobs WHERE room=$1", [
          body.room,
        ]);
        await db.query(
          "INSERT INTO aether.blocks(owner,peer) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [user.id, peer],
        );
        await endRoom(db, body.room);
      } else
        await db.query("DELETE FROM aether.blocks WHERE owner=$1 AND peer=$2", [
          user.id,
          peer,
        ]);
      await notify(db, user.id, peer);
      return { ok: true };
    }),
  );
});
