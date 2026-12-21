import { AwsClient } from "aws4fetch";
import { Failure, pool } from "./server";
import type { PoolClient } from "pg";

export interface Slot {
  object_id: string;
  remote: boolean;
  ready: boolean;
  bytes: number;
  digest: string;
}

export function storage() {
  const {
    VOICE_S3_URL: base,
    VOICE_S3_REGION: region,
    VOICE_S3_ACCESS_KEY_ID: accessKeyId,
    VOICE_S3_SECRET_ACCESS_KEY: secretAccessKey,
  } = process.env;
  if (!base && !region && !accessKeyId && !secretAccessKey) return null;
  if (
    !base ||
    !region ||
    !accessKeyId ||
    !secretAccessKey ||
    !/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9._-]+)*\/?$/i.test(base)
  )
    throw new Failure(503, "Проверьте настройки хранилища");
  return {
    base: base.replace(/\/$/, ""),
    client: new AwsClient({
      accessKeyId,
      secretAccessKey,
      region,
      service: "s3",
    }),
  };
}

export async function signedUrl(
  id: string,
  method: "GET" | "PUT" | "DELETE" | "HEAD",
  headers: Record<string, string> = {},
) {
  const s3 = storage();
  if (!s3) throw new Failure(503, "Хранилище недоступно");
  const request = await s3.client.sign(
    s3.base + "/voice/" + id + "?X-Amz-Expires=120",
    {
      method,
      headers,
      aws: { signQuery: true, allHeaders: true },
    },
  );
  return request.url;
}
export async function ticket(slot: Slot) {
  if (slot.ready) return { kind: "ready" };
  if (!slot.remote) return { kind: "database" };
  const headers = {
    "if-none-match": "*",
    "x-amz-checksum-sha256": Buffer.from(slot.digest, "base64url").toString(
      "base64",
    ),
    "content-type": "application/octet-stream",
  };
  return {
    kind: "s3",
    headers,
    url: await signedUrl(slot.object_id, "PUT", {
      ...headers,
      "content-length": String(slot.bytes),
    }),
  };
}
export async function checkObject(slot: Slot) {
  const headers = { "x-amz-checksum-mode": "ENABLED" };
  const response = await fetch(
    await signedUrl(slot.object_id, "HEAD", headers),
    {
      method: "HEAD",
      headers,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!response.ok) throw new Failure(503, "Не удалось проверить загрузку");
  if (
    Number(response.headers.get("content-length")) !== slot.bytes ||
    response.headers.get("x-amz-checksum-sha256") !==
      Buffer.from(slot.digest, "base64url").toString("base64")
  )
    throw new Failure(409, "Контрольная сумма записи не совпала");
}
export async function attachVoice(
  db: PoolClient,
  room: string,
  seq: number,
  sender: string,
  clientId: string,
  digest: string,
) {
  const attached = await db.query(
    `UPDATE aether.voice SET seq=$2
    WHERE room=$1 AND sender=$3 AND client_id=$4 AND digest=$5
    AND ready AND NOT cleaning AND seq IS NULL`,
    [room, seq, sender, clientId, digest],
  );
  if (!attached.rowCount)
    throw new Failure(409, "Загрузите голосовое сообщение заново");
}

// Mark first so a retry cannot attach an object while it is being removed.
// Failed remote deletes remain eligible on the next sweep.
export async function cleanupVoice() {
  const { rows } = await pool().query<{ object_id: string; remote: boolean }>(`
    UPDATE aether.voice SET cleaning=true,touched=now()
    WHERE object_id IN (SELECT object_id FROM aether.voice
      WHERE seq IS NULL AND (
        (NOT cleaning AND touched < now()-interval '24 hours') OR
        (cleaning AND touched < now()-interval '5 minutes')
      )
      ORDER BY touched LIMIT 24 FOR UPDATE SKIP LOCKED)
    RETURNING object_id,remote`);
  await Promise.all(
    rows.map(async (row) => {
      if (row.remote) {
        const response = await fetch(await signedUrl(row.object_id, "DELETE"), {
          method: "DELETE",
          redirect: "error",
          signal: AbortSignal.timeout(6000),
        });
        if (!response.ok && response.status !== 404)
          throw Error("Voice cleanup failed");
      }
      await pool().query(
        "DELETE FROM aether.voice WHERE object_id=$1 AND cleaning AND seq IS NULL",
        [row.object_id],
      );
    }),
  );
}
