import { z } from "zod";
import {
  Failure,
  protectedRoute,
  input,
  transaction,
  limit,
  notify,
} from "@/lib/chat/server";
import { isBlocked, membership } from "@/lib/chat/rooms";
import { expireCalls } from "@/lib/rtc/registry";
import { verifyCall, type Wire } from "@/lib/rtc/protocol";

const ref = { id: z.uuid(), room: z.uuid(), tab: z.uuid() };
const token = z.string().max(48000);
const revision = z.number().int().positive().max(10000);
const action = z.discriminatedUnion("action", [
  z.strictObject({
    ...ref,
    action: z.literal("start"),
    video: z.boolean(),
    token,
  }),
  z.strictObject({ ...ref, action: z.literal("accept") }),
  z.strictObject({ ...ref, action: z.literal("decline") }),
  z.strictObject({
    ...ref,
    action: z.literal("finish"),
    failed: z.boolean().optional(),
  }),
  z.strictObject({ ...ref, action: z.literal("offer"), revision, token }),
  z.strictObject({ ...ref, action: z.literal("answer"), revision, token }),
  z.strictObject({
    ...ref,
    action: z.literal("tick"),
    revision,
    connected: z.boolean(),
    restart: z.boolean(),
  }),
  z.strictObject({ action: z.literal("seen"), ids: z.array(z.uuid()).max(25) }),
]);
type Row = Wire & {
  caller: string;
  callee: string;
  video: boolean;
  caller_session: string;
  caller_tab: string;
  callee_session: string | null;
  callee_tab: string | null;
  ended_at: Date | null;
};
const unavailable = () =>
  new Failure(409, "Вызов завершён или принят на другом устройстве");
export const POST = protectedRoute(async (req, user) => {
  const body = await input(req, action, 51000);
  await limit("calls:" + user.id, 150);
  if (body.action === "start") await limit("dial:" + user.id, 10);
  const result = await transaction(async (db) => {
    if (body.action === "seen") {
      await db.query(
        "UPDATE aether.calls SET missed_seen=true WHERE callee=$1 AND status='missed' AND id=ANY($2::uuid[])",
        [user.id, body.ids],
      );
      await notify(db, user.id);
      return { ok: true };
    }
    const { id, room, tab } = body;
    const { peer } = await membership(db, room, user.id, true);
    if (!peer || (await isBlocked(db, user.id, peer)))
      throw new Failure(403, "Звонок недоступен");
    // Serialize simultaneous outgoing and crossing calls in different rooms.
    if (body.action === "start")
      await db.query(
        "SELECT id FROM aether.users WHERE id IN ($1,$2) ORDER BY id FOR NO KEY UPDATE",
        [user.id, peer],
      );
    await expireCalls(db, [user.id, peer]);
    const read = async () =>
      (
        await db.query<Row>(
          "SELECT * FROM aether.calls WHERE id=$1 AND room=$2 FOR UPDATE",
          [id, room],
        )
      ).rows[0];
    let row = await read();
    const check = async (
      side: "offer" | "answer",
      video: boolean,
      revision: number,
      packet: string,
    ) => {
      const key = (
        await db.query(
          "SELECT public_key FROM aether.device_keys WHERE session_id=$1 AND owner=$2",
          [user.sessionId, user.id],
        )
      ).rows[0]?.public_key;
      if (!key) throw new Failure(403, "Нет ключа устройства");
      await verifyCall(
        key,
        { id, room, sender: user.id, recipient: peer, side, video, revision },
        packet,
      ).catch(() => {
        throw new Failure(400, "Неверная подпись звонка");
      });
    };
    if (body.action === "start" && !row) {
      await check("offer", body.video, 1, body.token);
      const busy = await db.query(
        "SELECT 1 FROM aether.calls WHERE ended_at IS NULL AND (caller IN ($1,$2) OR callee IN ($1,$2)) LIMIT 1",
        [user.id, peer],
      );
      const taken = !!busy.rowCount;
      await db.query(
        `INSERT INTO aether.calls(id,room,caller,callee,caller_session,caller_tab,video,status,offer,ended_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $8='busy' THEN now() END)`,
        [
          id,
          room,
          user.id,
          peer,
          user.sessionId,
          tab,
          body.video,
          taken ? "busy" : "ringing",
          taken ? null : body.token,
        ],
      );
      await notify(db, ...(taken ? [user.id] : [user.id, peer]));
      row = await read();
    }
    if (!row) throw new Failure(404, "Вызов не найден");
    const caller = row.caller === user.id;
    const mine = caller
      ? row.caller_session === user.sessionId && row.caller_tab === tab
      : row.callee_session === user.sessionId && row.callee_tab === tab;
    const ringing = !caller && row.status === "ringing";
    if (
      !mine &&
      !(ringing && (body.action === "accept" || body.action === "decline"))
    )
      throw unavailable();
    if (row.ended_at) return { status: row.status };
    let changed = true;
    if (body.action === "start") {
      if (!caller || row.offer !== body.token) throw unavailable();
      changed = false;
    } else if (body.action === "accept") {
      if (caller) throw unavailable();
      if (ringing)
        await db.query(
          `UPDATE aether.calls SET status='connecting',callee_session=$2,callee_tab=$3,accepted_at=now(),callee_seen=now() WHERE id=$1`,
          [id, user.sessionId, tab],
        );
      else changed = false;
    } else if (body.action === "finish" || body.action === "decline") {
      if (body.action === "decline" && !ringing) throw unavailable();
      const status =
        body.action === "decline"
          ? "declined"
          : body.failed
            ? "failed"
            : row.status === "ringing"
              ? "missed"
              : row.status === "active"
                ? "ended"
                : "failed";
      await db.query(
        "UPDATE aether.calls SET status=$2,ended_at=now(),offer=NULL,answer=NULL WHERE id=$1",
        [id, status],
      );
    } else if (body.action === "offer") {
      if (!caller || row.status !== "active") throw unavailable();
      if (row.revision === body.revision && row.offer === body.token)
        changed = false;
      else {
        if (body.revision !== row.revision + 1 || !row.answer)
          throw unavailable();
        await check("offer", row.video, body.revision, body.token);
        await db.query(
          "UPDATE aether.calls SET offer=$2,revision=$3,answer=NULL,restart=false WHERE id=$1",
          [id, body.token, body.revision],
        );
      }
    } else if (body.action === "answer") {
      if (caller || body.revision !== row.revision) throw unavailable();
      if (row.answer === body.token) changed = false;
      else {
        if (row.answer) throw unavailable();
        await check("answer", row.video, body.revision, body.token);
        await db.query("UPDATE aether.calls SET answer=$2 WHERE id=$1", [
          id,
          body.token,
        ]);
      }
    } else {
      const ready =
        body.connected && !!row.answer && body.revision === row.revision;
      const restart =
        body.restart &&
        row.status === "active" &&
        !!row.answer &&
        body.revision === row.revision;
      const side = caller ? "caller" : "callee";
      await db.query(
        `UPDATE aether.calls SET ${side}_seen=now(),${side}_ready=$2,restart=restart OR $3 WHERE id=$1`,
        [id, ready, restart],
      );
      if (row.status === "connecting" && ready)
        await db.query(
          "UPDATE aether.calls SET status='active',connected_at=now() WHERE id=$1 AND caller_ready AND callee_ready",
          [id],
        );
      changed = false;
    }
    const current = await read();
    if (changed) await notify(db, user.id, peer);
    return {
      status: current.status,
      revision: current.revision,
      restart: current.restart,
      offer: caller ? null : current.offer,
      answer: caller ? current.answer : null,
    };
  });
  return Response.json(result);
});
