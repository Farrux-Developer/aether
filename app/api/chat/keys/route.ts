import { z } from "zod";
import { checkProof, publicDevice } from "@/lib/chat/envelope";
import {
  Failure,
  input,
  limit,
  protectedRoute,
  transaction,
  notify,
} from "@/lib/chat/server";
import { membership, isBlocked } from "@/lib/chat/rooms";
import { directory } from "@/lib/chat/directory";

export const POST = protectedRoute(async (req, user) => {
  await limit("keys:" + user.id, 180);
  const data = await input(
    req,
    z.discriminatedUnion("action", [
      z.strictObject({
        action: z.literal("register"),
        key: publicDevice,
        proof: z.string().max(1500),
      }),
      z.strictObject({ action: z.literal("lookup"), room: z.uuid() }),
    ]),
  );
  if (data.action === "lookup") {
    return Response.json(
      await transaction(async (db) => {
        const { peer } = await membership(db, data.room, user.id);
        if (!peer || (await isBlocked(db, user.id, peer)))
          throw new Failure(403, "Диалог недоступен");
        return {
          peer,
          keys: (await directory(db, user.id, peer)).map((r) => r.key),
        };
      }),
    );
  }
  if (data.key.owner !== user.id) throw new Failure(403, "Неверный владелец");
  try {
    await checkProof(data.key, user.sessionId, data.proof);
  } catch {
    throw new Failure(400, "Не удалось проверить ключ");
  }
  return Response.json(
    await transaction(async (db) => {
      const insert = await db.query(
        `INSERT INTO aether.device_keys(id,owner,session_id,public_key)
   VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [data.key.id, user.id, user.sessionId, data.key],
      );
      if (!insert.rowCount) {
        const match = await db.query(
          "SELECT 1 FROM aether.device_keys WHERE id=$1 AND session_id=$2 AND owner=$3",
          [data.key.id, user.sessionId, user.id],
        );
        if (!match.rowCount)
          throw new Failure(409, "Ключ устройства потерян. Войдите заново.");
      } else await notify(db, user.id);
      return { ok: true };
    }),
  );
});
