import { z } from "zod";
import { subscription, vapid } from "@/lib/chat/push";
import { membership } from "@/lib/chat/rooms";
import {
  Failure,
  input,
  limit,
  pool,
  protectedRoute,
  transaction,
} from "@/lib/chat/server";

export const GET = protectedRoute(async (_, user) => {
  await limit("push-status:" + user.id, 120);
  const key = vapid()?.publicKey ?? null;
  const { rows } = await pool().query(
    `SELECT id FROM aether.push_subscriptions
    WHERE session_id=$1 AND expires_at>now() AND vapid=$2`,
    [user.sessionId, key],
  );
  return Response.json({ key, id: rows[0]?.id ?? null });
});

export const POST = protectedRoute(async (req, user) => {
  await limit("push:" + user.id, 40);
  const data = await input(
    req,
    z.discriminatedUnion("action", [
      z.strictObject({
        action: z.literal("subscribe"),
        subscription,
        key: z.string().max(100),
      }),
      z.strictObject({ action: z.literal("unsubscribe") }),
      z.strictObject({
        action: z.literal("mute"),
        room: z.uuid(),
        muted: z.boolean(),
      }),
    ]),
  );
  return Response.json(
    await transaction(async (db) => {
      if (data.action === "mute") {
        const { peer } = await membership(db, data.room, user.id, true);
        if (!peer) throw new Failure(400, "Выберите личный диалог");
        if (data.muted) {
          await db.query(
            "INSERT INTO aether.push_mutes(owner,room) VALUES ($1,$2) ON CONFLICT DO NOTHING",
            [user.id, data.room],
          );
          await db.query(
            `DELETE FROM aether.push_jobs j USING aether.push_subscriptions p,aether.sessions s
          WHERE j.room=$1 AND j.subscription=p.id AND p.session_id=s.id AND s.user_id=$2`,
            [data.room, user.id],
          );
        } else
          await db.query(
            "DELETE FROM aether.push_mutes WHERE owner=$1 AND room=$2",
            [user.id, data.room],
          );
        return { ok: true };
      }
      await db.query("SELECT id FROM aether.sessions WHERE id=$1 FOR UPDATE", [
        user.sessionId,
      ]);
      if (data.action === "unsubscribe") {
        await db.query(
          "DELETE FROM aether.push_subscriptions WHERE session_id=$1",
          [user.sessionId],
        );
        return { ok: true };
      }
      const config = vapid();
      if (!config || config.publicKey !== data.key)
        throw new Failure(409, "Обновите настройки уведомлений");
      const { endpoint, keys, expirationTime } = data.subscription;
      if (expirationTime && expirationTime <= Date.now())
        throw new Failure(400, "Срок подписки истёк");
      const expires = new Date(
        Math.min(Date.parse(user.expiresAt), expirationTime ?? Infinity),
      );
      await db.query(
        `DELETE FROM aether.push_subscriptions WHERE
      (session_id=$1 AND (endpoint<>$2 OR p256dh<>$3 OR auth<>$4 OR vapid<>$5)) OR
      (endpoint=$2 AND expires_at<=now())`,
        [user.sessionId, endpoint, keys.p256dh, keys.auth, data.key],
      );
      const { rows } = await db.query(
        `
      INSERT INTO aether.push_subscriptions AS p(session_id,endpoint,p256dh,auth,vapid,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT(endpoint) DO UPDATE SET expires_at=excluded.expires_at
      WHERE p.session_id=excluded.session_id RETURNING id`,
        [user.sessionId, endpoint, keys.p256dh, keys.auth, data.key, expires],
      );
      if (!rows.length)
        throw new Failure(409, "Подписка принадлежит другому сеансу");
      return rows[0];
    }),
  );
});
