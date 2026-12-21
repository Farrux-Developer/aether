import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { database, serve } from "../scripts/local.mjs";
import { migrate } from "../scripts/migrate.mjs";

const users = Number(process.env.LOAD_USERS || 8),
  rounds = Number(process.env.LOAD_ROUNDS || 20);
const room = "00000000-0000-4000-8000-000000000000";
const origin = "http://127.0.0.1:3470";
const invite = randomUUID();
const config = {
  AETHER_INVITE_HASHES: createHash("sha256").update(invite).digest("hex"),
  AETHER_METRICS: "1",
};
async function post(path, data, cookie = "", expected = 200) {
  const response = await fetch(origin + "/api/" + path, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(15000),
  });
  await response.arrayBuffer();
  assert.equal(response.status, expected, path);
  return response.headers.get("set-cookie")?.split(";")[0];
}
test("group access, concurrent chat, backup, recovery and switch back", async (t) => {
  assert.ok(
    Number.isInteger(users) &&
      users > 0 &&
      users <= 35 &&
      Number.isInteger(rounds) &&
      rounds > 0 &&
      rounds <= 300,
  );
  const dir = await mkdtemp(".aether-test-");
  const { db, url } = await database(dir, 55440);
  const sql = new Client({ connectionString: url });
  let server;
  async function stop() {
    if (server && server.exitCode === null) {
      const done = once(server, "exit");
      server.kill();
      await done;
    }
  }
  t.after(async () => {
    await stop();
    await sql.end();
    await db.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await sql.connect();
  async function start(target) {
    server = serve("start", 3470, target, false, config);
    for (let i = 0; i < 90; i++) {
      if (
        await fetch(origin + "/api/health")
          .then((r) => r.ok)
          .catch(() => false)
      )
        return;
      await delay(300);
    }
    assert.fail("health timeout");
  }
  await start(url);
  const account = {
    action: "register",
    username: "pilot0",
    password: randomUUID(),
  };
  await post("auth/session", account, "", 403);
  const cookies = [];
  for (let i = 0; i < users; i++)
    cookies.push(
      await post("auth/session", { ...account, username: "pilot" + i, invite }),
    );
  const times = [];
  const startTime = performance.now();
  await Promise.all(
    cookies.map(async (cookie) => {
      for (let i = 0; i < rounds; i++) {
        const before = performance.now();
        if (i % 5 === 0)
          await post(
            "rtc/send",
            {
              kind: "message",
              room,
              body: "release-sentinel",
              clientId: randomUUID(),
            },
            cookie,
          );
        else await post("chat/sync", { room }, cookie);
        times.push(performance.now() - before);
      }
    }),
  );
  times.sort((a, b) => a - b);
  console.log({
    users,
    requests: times.length,
    p95ms: Math.round(times[Math.ceil(times.length * 0.95) - 1]),
    rps: Math.round((times.length * 1000) / (performance.now() - startTime)),
  });
  await stop();
  const parsed = new URL(url);
  const env = {
    ...process.env,
    PGHOST: parsed.hostname,
    PGPORT: parsed.port,
    PGPASSWORD: parsed.password,
    PGUSER: parsed.username,
    PGDATABASE: "postgres",
  };
  const run = promisify(execFile);
  const archive = dir + "/snapshot";
  await run("sh", ["scripts/backup.sh", archive], { env });
  await sql.query("CREATE DATABASE recovered");
  const target = new URL(url);
  target.pathname = "/recovered";
  const recovery = { env: { ...env, PGDATABASE: "recovered" } };
  await run("sh", ["scripts/restore.sh", archive], recovery);
  await assert.rejects(run("sh", ["scripts/restore.sh", archive], recovery));
  await migrate(target.href);
  for (const source of [target.href, url]) {
    const client = new Client({ connectionString: source });
    await client.connect();
    try {
      const { rows } = await client.query(
        "SELECT count(*)::int AS total FROM aether.messages WHERE body='release-sentinel'",
      );
      assert.equal(rows[0].total, users * Math.ceil(rounds / 5));
    } finally {
      await client.end();
    }
    await start(source);
    await post("chat/sync", { room }, cookies[0]);
    await stop();
  }
});
