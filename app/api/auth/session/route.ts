import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  route,
  protectedRoute,
  limit,
  Failure,
  hash,
  input,
  COOKIE,
  transaction,
  pool,
  notify,
} from "@/lib/chat/server";

const credentials = z
  .object({
    invite: z.string().max(128).optional(),
    action: z.enum(["register", "login"]),
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_]{3,32}$/),
    password: z.string().min(12).max(128),
  })
  .strict();

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (e, value) => (e ? reject(e) : resolve(value)),
    ),
  );
}
const lifetime = 14 * 86400;
export const POST = route(async (req) => {
  const { action, username, password, invite } = await input(
    req,
    credentials,
    2048,
  );
  // Only trust the deployment proxy's forwarded IP, never a client-provided IP locally.
  const source = process.env.VERCEL
    ? req.headers.get("x-vercel-forwarded-for")?.split(",")[0]
    : "local";
  await limit("auth:" + source, 40);
  await limit(action + ":" + username, 10, 300);
  const allowed = process.env.AETHER_INVITE_HASHES?.trim();
  if (action === "register" && allowed) {
    const digest = hash(invite?.trim() ?? "");
    if (
      !invite?.trim() ||
      !allowed.split(",").some((item) => item.trim() === digest)
    )
      throw new Failure(
        403,
        "Для регистрации нужен действующий код приглашения",
      );
  }
  const existing =
    action === "login"
      ? (
          await pool().query(
            "SELECT id,password_hash FROM aether.users WHERE username=$1",
            [username],
          )
        ).rows[0]
      : null;
  const salt =
    existing?.password_hash.split(":")[1] ?? randomBytes(16).toString("hex");
  const key = await derive(password, salt);
  if (
    action === "login" &&
    (!existing ||
      !timingSafeEqual(
        key,
        Buffer.from(existing.password_hash.split(":")[2], "hex"),
      ))
  ) {
    throw new Failure(401, "Неверное имя или пароль");
  }
  const token = randomBytes(32).toString("hex");
  const session = await transaction(async (db) => {
    let id = existing?.id;
    if (action === "register") {
      const { rows } = await db.query(
        "INSERT INTO aether.users(username,password_hash) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id",
        [username, "scrypt-v1:" + salt + ":" + key.toString("hex")],
      );
      if (!rows.length) throw new Failure(409, "Имя уже занято");
      id = rows[0].id;
    }
    const previous = req.cookies.get(COOKIE)?.value;
    if (previous)
      await db.query("DELETE FROM aether.sessions WHERE token_hash=$1", [
        hash(previous),
      ]);
    const { rows } = await db.query(
      "INSERT INTO aether.sessions(user_id,token_hash,device) VALUES($1,$2,$3) RETURNING id,expires_at",
      [
        id,
        hash(token),
        (req.headers.get("user-agent") || "Браузер").slice(0, 180),
      ],
    );
    return {
      id,
      username,
      sessionId: rows[0].id,
      expiresAt: rows[0].expires_at,
    };
  });
  const response = NextResponse.json(session);
  response.cookies.set(COOKIE, token, {
    httpOnly: true,
    secure:
      process.env.NODE_ENV === "production" ||
      req.nextUrl.protocol === "https:",
    sameSite: "strict",
    path: "/",
    maxAge: lifetime,
  });
  return response;
});
export const GET = protectedRoute(async (_, user) => NextResponse.json(user));

export const DELETE = protectedRoute(async (req, user) => {
  const { id } = await input(req, z.object({ id: z.uuid() }));
  await transaction(async (db) => {
    await db.query("DELETE FROM aether.sessions WHERE user_id=$1 AND id=$2", [
      user.id,
      id,
    ]);
    await notify(db, user.id);
  });
  const res = NextResponse.json({ ok: true });
  if (user.sessionId === id) res.cookies.delete(COOKIE);
  return res;
});
