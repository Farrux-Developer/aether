import { createECDH, ECDH } from "node:crypto";
import { sendNotification } from "web-push";
import { z } from "zod";
import type { PoolClient } from "pg";
import { pool } from "./server";

function validPoint(value: string) {
  try {
    const raw = Buffer.from(value, "base64url");
    return (
      raw.length === 65 &&
      raw[0] === 4 &&
      ECDH.convertKey(raw, "prime256v1").toString("base64url") === value
    );
  } catch {
    return false;
  }
}
export function vapid() {
  const {
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: privateKey,
    VAPID_SUBJECT: subject,
  } = process.env;
  if (
    !publicKey ||
    !privateKey ||
    !subject ||
    !/^mailto:[^\s@]+@[^\s@]+$/.test(subject)
  )
    return null;
  try {
    const pair = createECDH("prime256v1");
    pair.setPrivateKey(Buffer.from(privateKey, "base64url"));
    if (
      pair.getPublicKey().toString("base64url") !== publicKey ||
      !/^[\w-]{43}$/.test(privateKey)
    )
      return null;
    return { publicKey, privateKey, subject };
  } catch {
    return null;
  }
}

// Push endpoints are supplied by browsers. Never turn them into an arbitrary
// outbound HTTP client. web-push makes a single HTTPS request without redirects.
function provider(value: string) {
  try {
    const u = new URL(value);
    return (
      value === u.href &&
      u.protocol === "https:" &&
      !u.port &&
      !u.username &&
      !u.password &&
      !u.hash &&
      u.pathname.length > 1 &&
      ([
        "fcm.googleapis.com",
        "updates.push.services.mozilla.com",
        "web.push.apple.com",
      ].includes(u.hostname) ||
        /^[a-z0-9-]+\.notify\.windows\.com$/.test(u.hostname))
    );
  } catch {
    return false;
  }
}
export const subscription = z.strictObject({
  endpoint: z.string().max(2048).refine(provider),
  expirationTime: z.number().int().positive().max(8640000000000000).nullish(),
  keys: z.strictObject({
    p256dh: z.string().length(87).refine(validPoint),
    auth: z.string().regex(/^[\w-]{22}$/),
  }),
});

export async function enqueuePush(
  db: PoolClient,
  room: string,
  seq: number,
  peer: string,
) {
  const config = vapid();
  if (!config) return;
  await db.query(
    `
    INSERT INTO aether.push_jobs(subscription,room,seq)
    SELECT p.id,$1,$2 FROM aether.push_subscriptions p
    JOIN aether.sessions s ON s.id=p.session_id
    JOIN aether.device_keys k ON k.session_id=s.id AND k.owner=s.user_id
    WHERE s.user_id=$3 AND p.vapid=$4 AND p.expires_at>now() AND s.expires_at>now()
    AND NOT EXISTS (SELECT 1 FROM aether.push_mutes WHERE owner=$3 AND room=$1)
    ON CONFLICT DO NOTHING`,
    [room, seq, peer, config.publicKey],
  );
}

type Job = { id: string; subscription: string; room: string; attempts: number };
type Target = { endpoint: string; p256dh: string; auth: string };
async function deliver(
  job: Job,
  config: NonNullable<ReturnType<typeof vapid>>,
) {
  // Recheck authorization after leasing, including jobs left by a prior process.
  const {
    rows: [target],
  } = await pool().query<Target>(
    `
    SELECT p.endpoint,p.p256dh,p.auth FROM aether.push_jobs j
    JOIN aether.push_subscriptions p ON p.id=j.subscription
    JOIN aether.sessions s ON s.id=p.session_id
    JOIN aether.messages m ON (m.room,m.seq)=(j.room,j.seq)
    WHERE j.id=$1 AND j.attempts=$2 AND p.vapid=$3 AND p.expires_at>now() AND s.expires_at>now()
    AND NOT EXISTS (SELECT 1 FROM aether.push_mutes WHERE owner=s.user_id AND room=j.room)
    AND NOT EXISTS (SELECT 1 FROM aether.receipts WHERE user_id=s.user_id AND room=j.room AND seen>=j.seq)
    AND NOT EXISTS (SELECT 1 FROM aether.blocks WHERE (owner=s.user_id AND peer=m.sender) OR (owner=m.sender AND peer=s.user_id))
    `,
    [job.id, job.attempts, config.publicKey],
  );
  if (target && provider(target.endpoint)) {
    try {
      await sendNotification(
        {
          endpoint: target.endpoint,
          keys: { auth: target.auth, p256dh: target.p256dh },
        },
        JSON.stringify({
          event: job.id,
          room: job.room,
          device: job.subscription,
        }),
        {
          vapidDetails: config,
          TTL: 600,
          timeout: 4000,
          topic: job.id.replaceAll("-", ""),
        },
      );
    } catch (err) {
      // Never log the error, which can include the full subscription URL.
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        await pool().query(
          "DELETE FROM aether.push_subscriptions WHERE id=$1",
          [job.subscription],
        );
        return;
      }
      if (
        job.attempts < 6 &&
        (!status || status >= 500 || status === 429 || status === 408)
      ) {
        await pool().query(
          "UPDATE aether.push_jobs SET due=now()+$3 * interval '1 second' WHERE id=$1 AND attempts=$2",
          [job.id, job.attempts, 30 * 2 ** (job.attempts - 1)],
        );
        return;
      }
    }
  }
  await pool().query(
    "DELETE FROM aether.push_jobs WHERE id=$1 AND attempts=$2",
    [job.id, job.attempts],
  );
}

export async function drainPush() {
  const config = vapid();
  if (!config) return;
  await pool().query(
    "DELETE FROM aether.push_subscriptions WHERE expires_at<=now()",
  );
  await pool().query(
    "DELETE FROM aether.push_jobs WHERE expires_at<=now() OR (attempts>=6 AND due<=now())",
  );
  for (let batch = 0; batch < 4; batch++) {
    const { rows } = await pool().query<Job>(`
      WITH picked AS (
        SELECT id FROM aether.push_jobs WHERE due<=now() AND attempts<6 AND expires_at>now()
        ORDER BY due LIMIT 8 FOR UPDATE SKIP LOCKED
      )
      UPDATE aether.push_jobs j SET due=now()+interval '1 minute', attempts=attempts+1
      FROM picked WHERE j.id=picked.id RETURNING j.id,j.subscription,j.room,j.attempts`);
    await Promise.all(rows.map((job) => deliver(job, config)));
    if (rows.length < 8) break;
  }
}
