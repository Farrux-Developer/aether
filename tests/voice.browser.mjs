import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createHash, randomBytes } from "node:crypto";
import { Client } from "pg";
import { chromium } from "playwright-core";
import { database, serve } from "../scripts/local.mjs";
import { provider } from "./voice-storage.mjs";

const port = 3467,
  origin = "http://127.0.0.1:" + port;
const byTitle = (p, title) => p.getByTitle(title, { exact: true });
const record = "Записать голосовое сообщение",
  stop = "Остановить запись",
  cancel = "Отменить запись";
async function signup(p, name) {
  p.setDefaultTimeout(12000);
  await p.goto(origin);
  await p.getByText("Зарегистрироваться").click();
  await p.getByPlaceholder("username").fill(name);
  await p.getByPlaceholder("От 12 символов").fill("only-test-password");
  await p.getByText("Создать аккаунт").click();
  await p.locator("h2").filter({ hasText: "Общий чат" }).waitFor();
  await p.waitForFunction(() => !!navigator.serviceWorker.controller);
}
async function released(p) {
  await p.waitForFunction(
    () =>
      window.tracks.length > 0 &&
      window.tracks.every((t) => t.readyState === "ended"),
  );
}
async function playable(p) {
  await p.waitForFunction(
    () => document.querySelector("audio")?.duration > 0.25,
  );
  return p.locator("audio").evaluate(async (a) => {
    await a.play();
    return a.duration;
  });
}
async function ready() {
  for (let i = 0; i < 100; i++) {
    if ((await fetch(origin + "/api/health").catch(() => null))?.ok) return;
    await sleep(100);
  }
  throw Error("Next did not start");
}

for (const remote of [false, true])
  test(
    "Voice notes with " +
      (remote ? "private HTTPS object storage" : "PostgreSQL"),
    { timeout: 90000 },
    async (t) => {
      const root = await mkdtemp(".aether-test-");
      const { db, url } = await database(root, 55437);
      const sql = new Client({ connectionString: url });
      const secret = randomBytes(32).toString("hex");
      Object.assign(process.env, {
        VOICE_S3_URL: "",
        VOICE_S3_REGION: "",
        VOICE_S3_ACCESS_KEY_ID: "",
        VOICE_S3_SECRET_ACCESS_KEY: "",
        CRON_SECRET: secret,
        VAPID_PUBLIC_KEY: "",
      });
      const bucket = remote ? await provider(root, origin) : null;
      const server = serve("start", port, url);
      let browser;
      t.after(async () => {
        await browser?.close();
        if (server.exitCode === null) {
          const exit = once(server, "exit");
          server.kill();
          await exit;
        }
        bucket?.server.close();
        await sql.end();
        await db.stop();
        await rm(root, { recursive: true, force: true });
      });
      await sql.connect();
      await ready();
      browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
        args: [
          "--use-fake-device-for-media-stream",
          "--use-fake-ui-for-media-stream",
        ],
      });
      const errors = [];
      async function profile(name) {
        const p = await browser.newPage({ ignoreHTTPSErrors: remote });
        p.on("pageerror", (e) => errors.push(e.message));
        await signup(p, name);
        return p;
      }
      const a = await profile("alice"),
        b = await profile("bob"),
        c = await profile("other");
      assert.equal(await byTitle(a, record).count(), 0);
      await a.getByLabel("Найти по имени").fill("bob");
      await byTitle(a, "Открыть диалог").click();
      await byTitle(a, record).waitFor();
      await a.evaluate((preferMp4) => {
        const supported = MediaRecorder.isTypeSupported.bind(MediaRecorder);
        if (preferMp4 && supported("audio/mp4")) {
          MediaRecorder.isTypeSupported = (type) =>
            type === "audio/mp4" && supported(type);
        }
        const start = MediaRecorder.prototype.start;
        MediaRecorder.prototype.start = function (...args) {
          window.chosenType = this.mimeType;
          return start.apply(this, args);
        };
        window.tracks = [];
        window.deny = true;
        const get = navigator.mediaDevices.getUserMedia.bind(
          navigator.mediaDevices,
        );
        navigator.mediaDevices.getUserMedia = async (opts) => {
          if (window.deny) throw new DOMException("Denied", "NotAllowedError");
          const stream = await get(opts);
          window.tracks.push(...stream.getTracks());
          return stream;
        };
      }, remote);
      await byTitle(a, record).click();
      await a.getByText(/Разрешите доступ к микрофону/).waitFor();
      await a.evaluate(() => {
        window.deny = false;
      });
      await byTitle(a, record).click();
      await byTitle(a, stop).waitFor();
      await byTitle(a, cancel).click();
      await released(a);
      assert.equal((await sql.query("SELECT * FROM aether.voice")).rowCount, 0);
      await byTitle(a, record).click();
      await byTitle(a, stop).waitFor();
      await a.locator(".row").filter({ hasText: "Общий чат" }).click();
      await released(a);
      await a.locator(".row .truncate").filter({ hasText: "bob" }).click();
      await a.getByLabel("Сообщение", { exact: true }).fill("Draft preserved");
      await a.context().setOffline(true);
      await a.getByRole("status").waitFor();
      await byTitle(a, record).click();
      await byTitle(a, stop).waitFor();
      await sleep(1200);
      await byTitle(a, stop).click();
      await released(a);
      const length = await playable(a);
      const format = await a.evaluate(() => window.chosenType);
      t.diagnostic("Recorded format: " + format);
      assert.match(format, /^audio\/(webm|mp4|ogg)/);
      await byTitle(a, "Отправить голосовое сообщение").click();
      await a
        .locator("article.pending")
        .getByText(/Голосовое сообщение/)
        .waitFor();
      await a.reload();
      await a
        .locator("article.pending")
        .getByText(/Голосовое сообщение/)
        .waitFor();
      assert.equal(
        await a.getByLabel("Сообщение", { exact: true }).inputValue(),
        "Draft preserved",
      );
      // Both losses happen after the respective database transactions commit.
      await a.evaluate(() => {
        window.sent = [];
        const original = window.fetch;
        const lost = new Set(["put", "finish", "encrypted"]);
        window.fetch = async (...args) => {
          const response = await original(...args);
          if (args[1]?.method === "PUT") {
            window.sent.push({ kind: "put", status: response.status });
            if (response.ok && lost.delete("put"))
              throw new TypeError("Lost PUT reply");
          }
          if (["/api/voice", "/api/rtc/send"].includes(args[0])) {
            const data = JSON.parse(args[1].body);
            const kind = data.action ?? data.kind;
            window.sent.push({
              kind,
              status: response.status,
              keys: Object.keys(data).sort(),
              packet: data.packet,
            });
            if (response.ok && lost.delete(kind))
              throw new TypeError("Lost acknowledgement");
          }
          return response;
        };
      });
      await a.context().setOffline(false);
      await b.locator(".row .truncate").filter({ hasText: "alice" }).click();
      await b.getByText(/Голосовое сообщение/).waitFor({ timeout: 22000 });
      await a.waitForFunction(
        () => window.sent.filter((e) => e.kind === "encrypted").length >= 2,
      );
      const sent = await a.evaluate(() => window.sent);
      if (remote)
        assert.deepEqual(
          sent.filter((e) => e.kind === "put").map((e) => e.status),
          [200, 412],
        );
      const packets = sent.filter((e) => e.kind === "encrypted");
      assert.equal(sent.filter((e) => e.kind === "finish").length, 1);
      assert.equal(new Set(packets.map((m) => m.packet)).size, 1);
      assert.ok(packets.every((m) => m.status === 200));
      assert.deepEqual(packets[0].keys, [
        "clientId",
        "kind",
        "packet",
        "room",
        "voice",
      ]);
      assert.equal(await b.locator("article").count(), 1);
      const {
        rows: [slot],
        rowCount,
      } = await sql.query("SELECT * FROM aether.voice");
      assert.equal(rowCount, 1);
      assert.equal(slot.seq, 1);
      assert.equal(slot.remote, remote);
      const path = "/bucket/voice/" + slot.object_id;
      const encrypted = remote ? bucket.objects.get(path) : slot.ciphertext;
      assert.equal(
        createHash("sha256").update(encrypted).digest("base64url"),
        slot.digest,
      );
      assert.equal(encrypted.length, Math.round(length * 32000) + 16);
      const api = (page, data) =>
        page.request.post(origin + "/api/voice", { data });
      const ref = {
        sender: slot.sender,
        room: slot.room,
        clientId: slot.client_id,
      };
      assert.equal((await api(c, { action: "read", ...ref })).status(), 404);
      const prepare = {
        action: "prepare",
        room: slot.room,
        clientId: crypto.randomUUID(),
        digest: slot.digest,
        bytes: slot.bytes,
      };
      assert.equal((await api(c, prepare)).status(), 404);
      assert.equal(
        (await api(a, { ...prepare, bytes: 2000000 })).status(),
        400,
      );
      assert.equal((await api(a, prepare)).status(), 200);
      assert.equal(
        (
          await api(b, { action: "read", ...ref, clientId: prepare.clientId })
        ).status(),
        404,
      );
      const replace = async (data) => {
        if (remote) bucket.objects.set(path, data);
        else
          await sql.query("UPDATE aether.voice SET ciphertext=$1 WHERE seq=1", [
            data,
          ]);
      };
      const damaged = Buffer.from(encrypted);
      damaged[0] ^= 1;
      await replace(damaged);
      await b.getByText(/Голосовое сообщение/).click();
      await b.getByText("Запись недоступна или повреждена").waitFor();
      await replace(encrypted);
      await b.getByText("Повторить загрузку").click();
      assert.equal(await playable(b), length);
      await b.context().setOffline(true);
      await b.reload();
      await b.getByText(/Голосовое сообщение/).click();
      assert.equal(await playable(b), length);
      await sql.query(
        "UPDATE aether.voice SET touched=now()-interval '2 days'",
      );
      assert.equal(
        (
          await fetch(origin + "/api/push/drain", {
            headers: { Authorization: "Bearer " + secret },
          })
        ).status,
        200,
      );
      assert.equal((await sql.query("SELECT * FROM aether.voice")).rowCount, 1);
      if (remote) assert.equal(bucket.objects.size, 1);
      assert.deepEqual(errors, []);
    },
  );
