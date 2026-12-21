import { protectedRoute, limit, Failure } from "@/lib/chat/server";
import { turnCredential } from "@/lib/signaling/turn";

export const GET = protectedRoute(async (_, user) => {
  await limit("turn:" + user.id, 30);
  const host = process.env.TURN_HOST,
    secret = process.env.TURN_SECRET;
  const tls = process.env.TURN_TLS_HOST;
  const relayOnly = process.env.TURN_ONLY === "1";
  if (!host && !secret && !relayOnly && !tls)
    return Response.json({ enabled: false });
  const valid = (host: string) => /^[a-zA-Z0-9.-]+:[0-9]{1,5}$/.test(host);
  if (!host || !valid(host) || !secret || (tls && !valid(tls)))
    throw new Failure(503, "Проверьте настройки TURN");
  const creds = await turnCredential(crypto.randomUUID(), secret, {
    host,
    ttlSeconds: 600,
  });
  const urls =
    process.env.TURN_TRANSPORT === "tcp"
      ? creds.urls.filter((u) => u.endsWith("tcp"))
      : creds.urls;
  if (tls) urls.push("turns:" + tls + "?transport=tcp");
  return Response.json({ enabled: true, ...creds, urls, relayOnly });
});
