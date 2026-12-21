import { signCall } from "../lib/rtc/protocol.ts";
import {
  generateDevice,
  proof,
  encryptText,
  decryptText,
  comparison,
} from "../lib/chat/envelope.ts";
import { Client } from "pg";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { database, serve } from "../scripts/local.mjs";
import { migrate } from "../scripts/migrate.mjs";

const first = 3461,
  second = 3462;
const origin = (port) => "http://127.0.0.1:" + port;
const globalRoom = "00000000-0000-4000-8000-000000000000";
const password = "test-passphrase-only";

async function send(
  port,
  path,
  {
    cookie = "",
    body,
    method = body ? "POST" : "GET",
    status = 200,
    headers,
  } = {},
) {
  const res = await fetch(origin(port) + "/api/" + path, {
    method,
    headers: {
      cookie,
      "content-type": "application/json",
      origin: origin(port),
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => null);
  assert.equal(res.status, status, path + " " + (data?.error ?? res.status));
  return { data, cookie: res.headers.get("set-cookie")?.split(";")[0] };
}
const register = (username) =>
  send(first, "auth/session", {
    body: { username, password, action: "register" },
  });

test("PostgreSQL + two Next instances", { timeout: 180000 }, async (t) => {
  const root = await mkdtemp(".aether-test-");
  const { db, url } = await database(root, 55433);
  const servers = new Map();
  async function start(port, listen = true) {
    const server = serve("start", port, url, listen);
    servers.set(port, server);
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw new Error("Next exited");
      const ready = await fetch(origin(port) + "/api/health").catch(() => null);
      if (ready?.ok) return;
      await sleep(100);
    }
    throw new Error("Server did not become ready");
  }
  async function stop(port) {
    const app = servers.get(port);
    if (app?.exitCode === null && app.signalCode === null) {
      const done = once(app, "exit");
      app.kill();
      await done;
    }
    servers.delete(port);
  }
  t.after(async () => {
    await Promise.all([...servers.keys()].map(stop));
    await db.stop();
    await rm(root, { recursive: true, force: true });
  });
  await t.test(
    "Upgrade from v1 preserves old DMs and rejects further plaintext",
    async () => {
      const setup = new Client({ connectionString: url });
      await setup.connect();
      try {
        await setup.query("CREATE DATABASE upgrade_test");
      } finally {
        await setup.end();
      }
      const target = new URL("/upgrade_test", url).href;
      const old = new Client({ connectionString: target });
      await old.connect();
      try {
        await old.query(
          await readFile(
            new URL("../db/001_chat.sql", import.meta.url),
            "utf8",
          ),
        );
        await old.query(`
        CREATE TABLE aether.migrations(name text PRIMARY KEY);
        INSERT INTO aether.migrations VALUES ('001_chat.sql');
        INSERT INTO aether.users(username,password_hash) VALUES ('old_a','unused'),('old_b','unused');
        INSERT INTO aether.rooms(a,b,last_seq) SELECT x.id,y.id,1 FROM aether.users x JOIN aether.users y ON x.id<y.id;
        INSERT INTO aether.messages(room,seq,sender,client_id,body)
          SELECT id,1,a,gen_random_uuid(),'Historical message' FROM aether.rooms WHERE a IS NOT NULL;
      `);
        await migrate(target);
        await migrate(target);
        const result = await old.query(
          "SELECT version,body,sender_key FROM aether.messages",
        );
        assert.deepEqual(result.rows, [
          { version: 1, body: "Historical message", sender_key: null },
        ]);
        await assert.rejects(
          old.query(`INSERT INTO aether.messages(room,seq,sender,client_id,body)
        SELECT id,2,a,gen_random_uuid(),'New plaintext' FROM aether.rooms WHERE a IS NOT NULL`),
          { code: "23514", constraint: "require_encrypted_dm" },
        );
      } finally {
        await old.end();
      }
    },
  );
  await migrate(url);
  await Promise.all([start(first), start(second)]);
  const a = await register("Alice"),
    b = await register("bob"),
    c = await register("charlie");
  const auth = (user, path, body, status = 200, port = first) =>
    send(port, path, { cookie: user.cookie, body, status }).then((r) => r.data);
  const sync = (user, room, options = {}, status = 200) =>
    auth(user, "chat/sync", { room, ...options }, status, second);
  await t.test(
    "registration is unique, legacy/demo routes closed, no header login",
    async () => {
      assert.equal(a.data.username, "alice");
      await send(first, "auth/session", {
        body: { action: "register", username: "alice", password },
        status: 409,
      });
      await send(first, "auth/session", {
        body: {
          action: "login",
          username: "alice",
          password: "incorrect-secret",
        },
        status: 401,
      });
      await send(first, "auth/session", {
        body: { username: "david", password: "abc", action: "register" },
        status: 400,
      });
      await send(first, "secure/whoami", {
        headers: { "x-aether-sub": a.data.id },
        status: 401,
      });
      for (const path of ["auth/open", "auth/srp/register", "selftest"])
        await send(first, path, { status: 404 });
      await send(first, "chat/sync", {
        body: { room: globalRoom },
        cookie: a.cookie,
        headers: { origin: "https://other.invalid" },
        status: 403,
      });
      assert.equal(
        (await auth(a, "auth/session", undefined, 200, second)).id,
        a.data.id,
      );
    },
  );
  const { id: room } = await auth(a, "chat/rooms", {
    action: "open",
    username: "bob",
  });
  const registerKey = async (user, device, status = 200) => {
    const token = await proof(device, user.data.sessionId);
    return auth(
      user,
      "chat/keys",
      { action: "register", key: device.public, proof: token },
      status,
    );
  };
  const alice = await generateDevice(a.data.id);
  const bob = await generateDevice(b.data.id);
  const lookup = { action: "lookup", room };
  const roster = [alice.public, bob.public];
  const context = (clientId) => ({ room, sender: a.data.id, clientId });
  const encrypt = async (
    keys = roster,
    text = "Привет",
    clientId = crypto.randomUUID(),
  ) => ({
    kind: "encrypted",
    room,
    clientId,
    packet: await encryptText(alice, keys, context(clientId), text),
  });
  const decode = (packet, key) =>
    decryptText(packet.packet, alice.public, context(packet.clientId), [
      { id: key.public.id, box: key.box },
    ]);
  await t.test(
    "Immutable device keys, ownership and proof of possession",
    async () => {
      await registerKey(a, alice);
      await registerKey(a, alice);
      await registerKey(b, bob);
      await registerKey(c, bob, 403);
      await registerKey(a, await generateDevice(a.data.id), 409);
      await auth(c, "chat/keys", lookup, 404);
      const bad = await generateDevice(c.data.id);
      await auth(
        c,
        "chat/keys",
        {
          action: "register",
          key: bad.public,
          proof: await proof(bad, a.data.sessionId),
        },
        400,
      );
      const list = await auth(a, "chat/keys", lookup);
      assert.equal(list.keys.length, 2);
      assert.equal(
        await comparison(room, list.keys),
        await comparison(room, roster.reverse()),
      );
      assert.ok(!JSON.stringify(list.keys).includes('"d":'));
    },
  );
  await t.test(
    "A voice note requires a signed attachment, an intact upload and a private room",
    async () => {
      const clientId = crypto.randomUUID();
      const voice = "a".repeat(43);
      const prepare = {
        action: "prepare",
        room,
        clientId,
        digest: voice,
        bytes: 8016,
      };
      await auth(a, "voice", { ...prepare, room: globalRoom }, 403);
      await auth(a, "voice", prepare);
      await auth(a, "voice", { ...prepare, bytes: 9000 }, 409);
      await auth(
        a,
        "voice",
        {
          room,
          clientId,
          action: "finish",
          digest: voice,
          data: Buffer.alloc(8016).toString("base64url"),
        },
        400,
      );
      const packet = await encryptText(
        alice,
        roster,
        { ...context(clientId), voice },
        "voice metadata",
      );
      const attempt = { kind: "encrypted", room, clientId, packet };
      await auth(a, "rtc/send", attempt, 400);
      await auth(a, "rtc/send", { ...attempt, voice: "b".repeat(43) }, 400);
      await auth(a, "rtc/send", { ...attempt, voice }, 409);
      assert.equal((await sync(b, room)).messages.length, 0);
    },
  );
  const message = await encrypt();
  await t.test(
    "Reject plaintext, altered signatures, substituted metadata and unrelated recipients",
    async () => {
      await auth(
        a,
        "rtc/send",
        {
          kind: "message",
          room,
          clientId: crypto.randomUUID(),
          body: "Привет",
        },
        400,
      );
      const altered = {
        ...message,
        packet:
          (message.packet[0] === "a" ? "b" : "a") + message.packet.slice(1),
      };
      await auth(a, "rtc/send", altered, 400);
      await assert.rejects(decode(altered, bob));
      await auth(
        a,
        "rtc/send",
        { ...message, clientId: crypto.randomUUID() },
        400,
      );
      await assert.rejects(
        decryptText(
          message.packet,
          alice.public,
          { ...context(message.clientId), room: globalRoom },
          [],
        ),
      );
      const unknown = await generateDevice(c.data.id);
      assert.equal(await decode(message, unknown), null);
      await auth(
        a,
        "rtc/send",
        await encrypt([...roster, unknown.public]),
        409,
      );
      const client = new Client({ connectionString: url });
      await client.connect();
      try {
        await assert.rejects(
          client.query(
            "INSERT INTO aether.messages(room,seq,sender,client_id,body) VALUES($1,1,$2,$3,'legacy')",
            [room, a.data.id, crypto.randomUUID()],
          ),
          { code: "23514" },
        );
      } finally {
        await client.end();
      }
    },
  );
  await t.test(
    "DM access, input constraints and idempotent concurrent retries",
    async () => {
      assert.equal(
        (await auth(b, "chat/rooms", { action: "open", username: "alice" })).id,
        room,
      );
      await sync(c, room, {}, 404);
      await sync(c, room, { before: 42 }, 404);
      await auth(c, "rtc/send", message, 404);
      await auth(a, "rtc/send", { ...message, body: "a".repeat(2001) }, 400);
      const result = await Promise.all(
        [first, second].map((port) => auth(a, "rtc/send", message, 200, port)),
      );
      assert.deepEqual(result, [{ seq: 1 }, { seq: 1 }]);
      await auth(
        a,
        "rtc/send",
        await encrypt(roster, "different", message.clientId),
        409,
      );
      const snap = await sync(b, room);
      assert.equal(snap.messages.length, 1);
      assert.equal(snap.messages[0].version, 2);
      assert.equal(snap.messages[0].body, message.packet);
      assert.equal(await decode(message, alice), "Привет");
      assert.equal(await decode(message, bob), "Привет");
      assert.ok(!JSON.stringify(snap).includes("Привет"));
      const dbClient = new Client({ connectionString: url });
      await dbClient.connect();
      try {
        const saved = await dbClient.query(
          "SELECT * FROM aether.messages WHERE room=$1",
          [room],
        );
        assert.equal(saved.rows[0].body, message.packet);
        assert.ok(!JSON.stringify(saved.rows).includes("Привет"));
      } finally {
        await dbClient.end();
      }
      assert.equal(snap.rooms.find((r) => r.id === room).unread, 1);
      assert.equal((await sync(c, globalRoom)).rooms.length, 1);
    },
  );
  await t.test("delivery and read positions never regress", async () => {
    await sync(b, room, { after: 1 });
    let receipt = (await sync(a, room)).rooms.find((r) => r.id === room);
    assert.equal(receipt.delivered, 1);
    assert.equal(receipt.seen, 0);
    await sync(b, room, { after: 1, read: true });
    await sync(b, room, { after: 0 });
    receipt = (await sync(a, room)).rooms.find((r) => r.id === room);
    assert.equal(receipt.seen, 1);
    await sync(b, room, { after: 2 }, 400);
  });
  await t.test("Postgres notification wakes the other instance", async () => {
    const response = await fetch(origin(second) + "/api/rtc/stream", {
      headers: { cookie: b.cookie },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    try {
      await reader.read();
      await auth(a, "rtc/send", {
        kind: "message",
        body: "public",
        room: globalRoom,
        clientId: crypto.randomUUID(),
      });
      assert.match(
        new TextDecoder().decode((await reader.read()).value),
        /data: sync/,
      );
    } finally {
      await reader.cancel();
    }
    assert.equal((await sync(c, globalRoom)).messages.length, 1);
  });
  await t.test(
    "legacy signaling is disabled and blocking applies both ways",
    async () => {
      const signal = { room, kind: "signal", data: { type: "bye" } };
      await auth(a, "rtc/send", signal, 400);
      assert.deepEqual((await sync(b, room)).calls, {
        incoming: null,
        recent: [],
      });
      await auth(b, "chat/rooms", { action: "block", room, blocked: true });
      await auth(
        a,
        "rtc/call",
        {
          action: "accept",
          room,
          id: crypto.randomUUID(),
          tab: crypto.randomUUID(),
        },
        403,
      );
      await auth(b, "rtc/send", message, 403);
      await auth(a, "rtc/send", message, 403);
      await auth(b, "chat/rooms", { action: "block", room, blocked: false });
    },
  );
  await t.test(
    "signed call context, one accepted tab, busy and stale call isolation",
    async () => {
      const rpc = (user, body, status = 200) =>
        auth(user, "rtc/call", body, status);
      const start = async () => {
        const id = crypto.randomUUID(),
          tab = crypto.randomUUID();
        const token = await signCall(
          alice,
          {
            id,
            room,
            video: false,
            side: "offer",
            revision: 1,
            sender: a.data.id,
            recipient: b.data.id,
          },
          "v=0\r\na=fingerprint:sha-256 synthetic-test\r\n",
        );
        return { action: "start", id, room, tab, token, video: false };
      };
      const request = await start();
      await rpc(a, { ...request, video: true }, 400);
      await rpc(a, { ...request, id: crypto.randomUUID() }, 400);
      assert.equal((await rpc(a, request)).status, "ringing");
      assert.equal((await rpc(a, request)).status, "ringing");
      assert.equal((await sync(b, room)).calls.incoming.id, request.id);
      assert.equal((await sync(c, globalRoom)).calls.incoming, null);
      assert.equal((await rpc(a, await start())).status, "busy");
      const attempts = [first, second].map(() => ({
        action: "accept",
        id: request.id,
        room,
        tab: crypto.randomUUID(),
      }));
      const replies = await Promise.all(
        attempts.map((data, i) =>
          fetch(origin([first, second][i]) + "/api/rtc/call", {
            method: "POST",
            headers: { cookie: b.cookie, "content-type": "application/json" },
            body: JSON.stringify(data),
          }),
        ),
      );
      assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
      const winner = replies.findIndex((r) => r.ok);
      assert.equal((await replies[winner].json()).offer, request.token);
      await rpc(b, { ...attempts[1 - winner], action: "finish" }, 409);
      await rpc(
        b,
        {
          ...attempts[winner],
          action: "answer",
          revision: 1,
          token: request.token,
        },
        400,
      );
      await rpc(b, { ...attempts[winner], action: "finish" });
      const next = await start();
      assert.equal((await rpc(a, next)).status, "ringing");
      await rpc(b, { ...attempts[winner], action: "finish" });
      assert.equal((await sync(b, room)).calls.incoming.id, next.id);
      await auth(b, "chat/rooms", { action: "block", room, blocked: true });
      assert.equal((await sync(b, room)).calls.incoming, null);
      await auth(b, "chat/rooms", { action: "block", room, blocked: false });
    },
  );
  await t.test("pagination and recovery after server restart", async () => {
    for (let i = 0; i < 51; i++) await auth(a, "rtc/send", await encrypt());
    await stop(second);
    await start(second, false);
    await send(second, "rtc/stream", { cookie: b.cookie, status: 204 });
    const latest = await sync(b, room);
    assert.equal(latest.messages.length, 50);
    assert.equal(latest.more, true);
    assert.equal(latest.messages.at(-1).seq, 52);
    assert.deepEqual(
      (await sync(b, room, { before: 3 })).messages.map((m) => m.seq),
      [1, 2],
    );
    assert.deepEqual(
      (await sync(b, room, { after: 50 })).messages.map((m) => m.seq),
      [51, 52],
    );
  });
  await t.test(
    "revocation is scoped, immediate and shared between instances",
    async () => {
      const other = await send(second, "auth/session", {
        body: { action: "login", username: "alice", password },
      });
      assert.equal((await auth(a, "auth/devices")).length, 2);
      const revoke = (cookie, id) =>
        send(first, "auth/session", { cookie, body: { id }, method: "DELETE" });
      await revoke(c.cookie, other.data.sessionId);
      await auth(other, "auth/session");
      const secondKey = await generateDevice(other.data.id);
      await registerKey(other, secondKey);
      const all = [...roster, secondKey.public];
      await auth(a, "rtc/send", await encrypt(), 409);
      const sent = await encrypt(all);
      await auth(a, "rtc/send", sent);
      assert.equal(await decode(sent, secondKey), "Привет");
      await revoke(a.cookie, other.data.sessionId);
      await auth(a, "rtc/send", await encrypt(all), 409);
      const fresh = await encrypt();
      await auth(a, "rtc/send", fresh);
      assert.equal(await decode(fresh, secondKey), null);
      assert.equal((await auth(b, "chat/keys", lookup)).keys.length, 2);
      await auth(other, "auth/session", undefined, 401, second);
      await revoke(a.cookie, a.data.sessionId);
      await sync(a, room, {}, 401);
    },
  );
  await t.test("rate limit shared between instances", async () => {
    for (let i = 0; i < 11; i++)
      await send(i % 2 ? first : second, "auth/session", {
        body: { action: "login", username: "no_such_user", password },
        status: i < 10 ? 401 : 429,
      });
  });
});
