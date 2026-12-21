import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import type { Session } from "./types";

export class Failure extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
const runtime = globalThis as typeof globalThis & { aetherPool?: Pool };
export function pool() {
  if (!process.env.DATABASE_URL)
    throw new Failure(
      503,
      "База не настроена. Для локальной работы запустите npm run dev:local.",
    );
  if (!runtime.aetherPool) {
    const db = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 4,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 5000,
    });
    db.on("error", () => console.error("PostgreSQL connection lost"));
    runtime.aetherPool = db;
  }
  return runtime.aetherPool;
}
export async function transaction<T>(fn: (db: PoolClient) => Promise<T>) {
  const db = await pool().connect();
  try {
    await db.query("BEGIN");
    const data = await fn(db);
    await db.query("COMMIT");
    return data;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}

export const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const COOKIE = "aether_sid";
export async function identify(req: NextRequest): Promise<Session> {
  const token = req.cookies.get(COOKIE)?.value;
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    const { rows } = await pool().query<Session>(
      `SELECT u.id, u.username, s.id AS "sessionId", s.expires_at AS "expiresAt" FROM aether.sessions s
     JOIN aether.users u ON u.id=s.user_id WHERE token_hash=$1 AND expires_at>now()`,
      [hash(token)],
    );
    if (rows[0]) return rows[0];
  }
  throw new Failure(401, "Войдите в аккаунт");
}

export async function limit(key: string, max: number, seconds = 60) {
  const result = await pool().query(
    `INSERT INTO aether.limits AS l VALUES ($1,1,now()+$2*interval '1 second')
 ON CONFLICT (key) DO UPDATE SET hits=CASE WHEN l.expires_at<=now() THEN 1 ELSE l.hits+1 END,
 expires_at=CASE WHEN l.expires_at<=now() THEN excluded.expires_at ELSE l.expires_at END RETURNING hits`,
    [hash(key), seconds],
  );
  if (result.rows[0].hits > max)
    throw new Failure(429, "Слишком много запросов. Повторите позже.");
  if (Math.random() < 0.02)
    await pool().query(
      "DELETE FROM aether.limits WHERE expires_at<=now(); DELETE FROM aether.sessions WHERE expires_at<=now(); DELETE FROM aether.signals WHERE expires_at<=now()",
    );
}

export async function input<T>(
  req: NextRequest,
  schema: z.ZodType<T>,
  max = 12000,
) {
  if (req.headers.get("content-type")?.split(";")[0] !== "application/json")
    throw new Failure(415, "Ожидается JSON");
  const reader = req.body?.getReader();
  if (!reader) throw new Failure(400, "Пустой запрос");
  const parts: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new Failure(413, "Слишком большой запрос");
    }
    parts.push(value);
  }
  let json;
  try {
    json = JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new Failure(400, "Некорректный JSON");
  }
  return schema.parse(json);
}

type Handler = (req: NextRequest) => Promise<Response>;
export function route(fn: Handler): Handler {
  return async (req) => {
    const start = performance.now();
    let status = 500;
    try {
      const origin = req.headers.get("origin");
      if (
        req.method !== "GET" &&
        (req.headers.get("sec-fetch-site") === "cross-site" ||
          (origin &&
            origin !==
              (process.env.APP_ORIGIN ||
                req.nextUrl.protocol + "//" + req.headers.get("host"))) ||
          !req.headers.get("content-type")?.startsWith("application/json"))
      ) {
        throw new Failure(403, "Запрос отклонён");
      }
      const response = await fn(req);
      response.headers.set("Cache-Control", "private, no-store, no-transform");
      status = response.status;
      return response;
    } catch (error) {
      const failure =
        error instanceof Failure
          ? error
          : error instanceof z.ZodError
            ? new Failure(400, "Проверьте формат данных")
            : new Failure(503, "Сервис временно недоступен");
      status = failure.status;
      return NextResponse.json(
        { error: failure.message },
        { status: failure.status, headers: { "Cache-Control": "no-store" } },
      );
    } finally {
      if (process.env.AETHER_METRICS === "1" || status >= 500) {
        const group = req.nextUrl.pathname.split("/")[2];
        const service = [
          "auth",
          "chat",
          "health",
          "rtc",
          "voice",
          "push",
          "secure",
        ].includes(group)
          ? group
          : "other";
        const metric = JSON.stringify({
          event: "aether.http",
          service,
          status,
          ms: Math.round(performance.now() - start),
        });
        if (status >= 500) console.error(metric);
        else console.info(metric);
      }
    }
  };
}
export function protectedRoute(
  fn: (req: NextRequest, user: Session) => Promise<Response>,
) {
  return route(async (req) => {
    const session = await identify(req);
    // A different tab may have replaced the shared browser cookie.
    if (
      req.headers.has("x-aether-session") &&
      req.headers.get("x-aether-session") !== session.sessionId
    )
      throw new Failure(401, "Аккаунт изменился");
    return fn(req, session);
  });
}

export async function notify(db: PoolClient, ...targets: string[]) {
  await db.query("SELECT pg_notify('aether_changes',$1)", [
    JSON.stringify(targets),
  ]);
}
