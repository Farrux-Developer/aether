import { protectedRoute, pool } from "@/lib/chat/server";
export const GET = protectedRoute(async (_, user) => {
  const { rows } = await pool().query(
    'SELECT id, device, last_seen AS "lastSeen" FROM aether.sessions WHERE user_id=$1 AND expires_at>now() ORDER BY last_seen DESC',
    [user.id],
  );
  return Response.json(rows);
});
