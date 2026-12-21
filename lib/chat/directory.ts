import type { PoolClient } from "pg";
import type { PublicDevice } from "./envelope";
import { Failure } from "./server";

export async function directory(
  db: PoolClient,
  owner: string,
  peer: string,
  lock = false,
) {
  // Session revocation and message acceptance must have a definite order.
  const { rows } = await db.query<{ key: PublicDevice; session: string }>(
    `
 SELECT k.public_key AS key, s.id AS session FROM aether.device_keys k
 JOIN aether.sessions s ON k.session_id=s.id AND s.user_id=k.owner
 WHERE k.owner IN ($1,$2) AND s.expires_at>clock_timestamp()
 ORDER BY k.id LIMIT 33 ${lock ? "FOR SHARE OF s,k" : ""}`,
    [owner, peer],
  );
  if (rows.length > 32)
    throw new Failure(409, "Слишком много устройств. Завершите старые сеансы.");
  return rows;
}
