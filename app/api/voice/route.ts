import { createHash } from "node:crypto";
import { z } from "zod";
import {
  Failure,
  input,
  limit,
  pool,
  protectedRoute,
  transaction,
} from "@/lib/chat/server";
import { membership, isBlocked } from "@/lib/chat/rooms";
import {
  storage,
  checkObject,
  signedUrl,
  ticket,
  type Slot,
} from "@/lib/chat/voice-store";

const ref = { room: z.uuid(), clientId: z.uuid() };
const upload = { ...ref, digest: z.string().regex(/^[\w-]{43}$/) };
const operation = z.discriminatedUnion("action", [
  z.strictObject({
    ...upload,
    action: z.literal("prepare"),
    bytes: z.number().int().min(8016).max(1920016),
  }),
  z.strictObject({
    ...upload,
    action: z.literal("finish"),
    data: z
      .string()
      .max(2560022)
      .regex(/^[\w-]+$/)
      .optional(),
  }),
  z.strictObject({ ...ref, action: z.literal("read"), sender: z.uuid() }),
]);

export const POST = protectedRoute(async (req, user) => {
  await limit("voice:" + user.id, 60);
  const data = await input(req, operation, 2570000);
  if (data.action === "read") {
    const {
      rows: [file],
    } = await pool().query<Slot & { ciphertext: Buffer | null }>(
      `
      SELECT v.object_id,v.remote,v.ciphertext FROM aether.voice v JOIN aether.rooms r ON r.id=v.room
      WHERE v.room=$1 AND v.sender=$2 AND v.client_id=$3 AND v.seq IS NOT NULL AND $4 IN (r.a,r.b)`,
      [data.room, data.sender, data.clientId, user.id],
    );
    if (!file) throw new Failure(404, "Запись недоступна");
    return Response.json(
      file.remote
        ? { url: await signedUrl(file.object_id, "GET") }
        : { data: file.ciphertext!.toString("base64url") },
    );
  }
  if (data.action === "prepare")
    await limit("voice-prepare:" + user.id, 15, 60);
  const slot = await transaction(async (db) => {
    const { peer } = await membership(db, data.room, user.id, true);
    if (!peer || (await isBlocked(db, user.id, peer)))
      throw new Failure(403, "Диалог недоступен");
    const args = [data.room, user.id, data.clientId, data.digest];
    if (data.action === "prepare") {
      const {
        rows: [entry],
      } = await db.query<Slot>(
        `
        INSERT INTO aether.voice AS v(room,sender,client_id,digest,bytes,remote)
        VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT(sender,client_id) DO UPDATE SET touched=now()
        WHERE v.room=$1 AND v.digest=$4 AND v.bytes=$5 AND NOT v.cleaning
        RETURNING object_id,bytes,digest,ready,remote`,
        [...args, data.bytes, !!storage()],
      );
      if (!entry) throw new Failure(409, "Конфликт загрузки");
      return entry;
    }
    const {
      rows: [entry],
    } = await db.query<Slot>(
      `SELECT object_id,bytes,digest,ready,remote
      FROM aether.voice WHERE room=$1 AND sender=$2 AND client_id=$3 AND digest=$4 AND NOT cleaning`,
      args,
    );
    if (!entry) throw new Failure(409, "Повторите загрузку");
    return entry;
  });
  if (data.action === "prepare") return Response.json(await ticket(slot));
  if (!slot.ready) {
    let bytes: Buffer | null = null;
    if (slot.remote) {
      if (data.data !== undefined)
        throw new Failure(400, "Используйте выданную ссылку");
      await checkObject(slot);
    } else {
      bytes = Buffer.from(data.data ?? "", "base64url");
      if (
        bytes.length !== slot.bytes ||
        createHash("sha256").update(bytes).digest("base64url") !== slot.digest
      )
        throw new Failure(400, "Повреждённый файл");
    }
    const result = await pool().query(
      `UPDATE aether.voice SET ready=true,ciphertext=$2,touched=now() WHERE object_id=$1 AND NOT cleaning`,
      [slot.object_id, bytes],
    );
    if (!result.rowCount) throw new Failure(409, "Повторите загрузку");
  }
  return Response.json({ ok: true });
});
