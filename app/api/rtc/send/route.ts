import { attachVoice } from "@/lib/chat/voice-store";
import { after } from "next/server";
import { enqueuePush, drainPush, vapid } from "@/lib/chat/push";
import { z } from "zod";
import {
  Failure,
  input,
  protectedRoute,
  limit,
  notify,
  transaction,
} from "@/lib/chat/server";
import { membership, isBlocked } from "@/lib/chat/rooms";
import { GLOBAL } from "@/lib/chat/types";

import { directory } from "@/lib/chat/directory";
import { verifyEnvelope } from "@/lib/chat/envelope";

const encrypted = z.strictObject({
  kind: z.literal("encrypted"),
  voice: z
    .string()
    .regex(/^[\w-]{43}$/)
    .optional(),
  room: z.uuid(),
  clientId: z.uuid(),
  packet: z
    .string()
    .max(36000)
    .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
});
const message = z
  .object({
    kind: z.literal("message"),
    room: z.uuid(),
    clientId: z.uuid(),
    body: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .refine((s) => !s.includes("\0")),
  })
  .strict();
export const POST = protectedRoute(async (req, user) => {
  const body = await input(
    req,
    z.discriminatedUnion("kind", [message, encrypted]),
    40000,
  );
  await limit(body.kind + ":" + user.id, 90);
  const result = await transaction(async (db) => {
    const { peer } = await membership(db, body.room, user.id, true);
    if (peer && (await isBlocked(db, user.id, peer)))
      throw new Failure(403, "Диалог заблокирован");
    if (Boolean(peer) !== (body.kind === "encrypted"))
      throw new Failure(400, "Для личных сообщений требуется шифрование");
    const content = body.kind === "encrypted" ? body.packet : body.body;
    // A lost acknowledgement may be retried after a recipient has signed out.
    // Only an identical previously committed packet is acknowledged.
    const prior = await db.query(
      "SELECT seq,room,body FROM aether.messages WHERE sender=$1 AND client_id=$2",
      [user.id, body.clientId],
    );
    if (prior.rows.length) {
      const row = prior.rows[0];
      if (row.room === body.room && row.body === content)
        return { seq: row.seq };
      throw new Failure(409, "Конфликт идентификатора сообщения");
    }
    let senderKey: string | null = null;
    if (peer && body.kind === "encrypted") {
      const devices = await directory(db, user.id, peer, true);
      const author = devices.find((d) => d.session === user.sessionId)?.key;
      if (!author || !devices.some((d) => d.key.owner === peer))
        throw new Failure(409, "Ключи устройств недоступны");
      const box = await verifyEnvelope(body.packet, author, {
        voice: body.voice,
        sender: user.id,
        room: body.room,
        clientId: body.clientId,
      }).catch(() => {
        throw new Failure(400, "Ошибка проверки подписи или формата сообщения");
      });
      const targets = new Set(box.recipients.map((r) => r.header.kid));
      if (
        targets.size !== devices.length ||
        devices.some((d) => !targets.has(d.key.id))
      )
        throw new Failure(
          409,
          "Изменился список устройств. Сверьте код и повторите отправку.",
        );
      senderKey = author.id;
    }
    const { rows } = await db.query(
      `INSERT INTO aether.messages(room,seq,sender,client_id,body,version,sender_key)
        SELECT id,last_seq+1,$2,$3,$4,$5,$6 FROM aether.rooms WHERE id=$1
        ON CONFLICT (sender,client_id) DO NOTHING RETURNING seq`,
      [
        body.room,
        user.id,
        body.clientId,
        content,
        senderKey ? 2 : 1,
        senderKey,
      ],
    );
    if (!rows.length)
      throw new Failure(409, "Конфликт идентификатора сообщения");
    await db.query(
      "UPDATE aether.rooms SET last_seq=$2, updated_at=clock_timestamp() WHERE id=$1",
      [body.room, rows[0].seq],
    );
    if (peer && body.kind === "encrypted" && body.voice)
      await attachVoice(
        db,
        body.room,
        rows[0].seq,
        user.id,
        body.clientId,
        body.voice,
      );
    if (peer) await enqueuePush(db, body.room, rows[0].seq, peer);
    await notify(db, ...(peer ? [user.id, peer] : [GLOBAL]));
    return rows[0];
  });
  if (body.kind === "encrypted" && vapid())
    after(async () => {
      await drainPush().catch(() => console.error("Push queue unavailable"));
    });
  return Response.json(result);
});
