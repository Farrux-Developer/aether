import { pool, route } from "@/lib/chat/server";
export const GET = route(async () => {
  await pool().query("SELECT 1 FROM aether.calls LIMIT 1");
  return Response.json({ ok: true });
});
