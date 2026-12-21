import { expireCalls } from "@/lib/rtc/registry";
import { transaction } from "@/lib/chat/server";
import { cleanupVoice } from "@/lib/chat/voice-store";
import { route, Failure } from "@/lib/chat/server";
import { drainPush } from "@/lib/chat/push";

export const maxDuration = 30;
export const GET = route(async (req) => {
  const secret = process.env.CRON_SECRET;
  if (
    !secret ||
    secret.length < 32 ||
    req.headers.get("authorization") !== "Bearer " + secret
  )
    throw new Failure(401, "Требуется авторизация");
  await Promise.all([
    drainPush(),
    cleanupVoice(),
    transaction((db) => expireCalls(db, null)),
  ]);
  return Response.json({ ok: true });
});
