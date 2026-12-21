import { jwtVerify } from "jose";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createECDH, randomBytes } from "node:crypto";
import { Client } from "pg";
import { generateVAPIDKeys } from "web-push";
import ece from "http_ece";
import { chromium } from "playwright-core";
import { database, serve } from "../scripts/local.mjs";

const port = 3466,
  origin = "http://127.0.0.1:" + port;
async function until(fn) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await sleep(100);
  }
  assert.fail("Timed out: " + fn.toString());
}
async function signup(p, name) {
  await p.goto(origin);
  await p.getByText("Зарегистрироваться").click();
  await p.getByPlaceholder("username").fill(name);
  await p.getByPlaceholder("От 12 символов").fill("only-test-password");
  await p.getByText("Создать аккаунт").click();
  await p.locator("h2").filter({ hasText: "Общий чат" }).waitFor();
  await p.waitForFunction(() => !!navigator.serviceWorker.controller);
}
async function api(page, body, expected = 200) {
  const response = await page.request.fetch(origin + "/api/push", {
    method: body ? "POST" : "GET",
    data: body,
  });
  assert.equal(response.status(), expected);
  return response.json();
}
test(
  "Web Push: opt-in, encrypted transport, closed tab, retries, mute and logout",
  { timeout: 100000 },
  async (t) => {
    const dir = await mkdtemp(".aether-test-");
    const { db, url } = await database(dir, 55436);
    const pair = generateVAPIDKeys();
    const secret = randomBytes(32).toString("hex");
    Object.assign(process.env, {
      VAPID_PUBLIC_KEY: pair.publicKey,
      VAPID_PRIVATE_KEY: pair.privateKey,
      VAPID_SUBJECT: "mailto:tests@example.org",
      CRON_SECRET: secret,
      TEST_PUSH: dir,
      NODE_OPTIONS: "--import=./tests/push-provider.mjs",
    });
    const status = (code) => writeFile(dir + "/status", String(code));
    await status(201);
    await writeFile(dir + "/requests", "");
    const requests = async () =>
      (await readFile(dir + "/requests", "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s));
    const server = serve("start", port, url);
    const sql = new Client({ connectionString: url });
    let browser;
    t.after(async () => {
      await browser?.close();
      await sql.end();
      if (server.exitCode === null) {
        const exit = once(server, "exit");
        server.kill();
        await exit;
      }
      await db.stop();
      await rm(dir, { recursive: true, force: true });
    });
    await sql.connect();
    await until(
      async () => (await fetch(origin + "/api/health").catch(() => null))?.ok,
    );
    const drain = () =>
      fetch(origin + "/api/push/drain", {
        headers: { Authorization: "Bearer " + secret },
      });
    assert.equal((await fetch(origin + "/api/push/drain")).status, 401);
    assert.equal((await fetch(origin + "/api/push")).status, 401);
    const receiver = createECDH("prime256v1");
    const authSecret = randomBytes(16);
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fcm/send/aether-test",
      expirationTime: null,
      keys: {
        p256dh: receiver.generateKeys().toString("base64url"),
        auth: authSecret.toString("base64url"),
      },
    };
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
    const ctx = await browser.newContext();
    ctx.setDefaultTimeout(10000);
    // Stand in for the permission sheet and remote browser subscription only.
    await ctx.addInitScript((sub) => {
      window.prompts = 0;
      Object.defineProperty(Notification, "permission", {
        get: () => "default",
      });
      window.answer = "denied";
      Notification.requestPermission = async () => {
        window.prompts++;
        return window.answer;
      };
      PushManager.prototype.getSubscription = async () => null;
      PushManager.prototype.subscribe = async (options) => {
        if (
          !options.userVisibleOnly ||
          options.applicationServerKey.byteLength !== 65
        )
          throw Error("Missing application key");
        return { toJSON: () => sub };
      };
    }, subscription);
    const sender = await browser.newPage();
    sender.setDefaultTimeout(10000);
    let page = await ctx.newPage();
    await signup(page, "recipient");
    await signup(sender, "originator");
    const settings = async () =>
      page.getByTitle("Уведомления", { exact: true }).click();
    const close = async () =>
      page.getByTitle("Закрыть", { exact: true }).click();
    const enable = async () => page.getByText("Включить на устройстве").click();
    await settings();
    await page.getByText("Включить на устройстве").waitFor();
    assert.equal(await page.evaluate(() => window.prompts), 0);
    await enable();
    await page.getByText(/Браузер запретил/).waitFor();
    assert.equal((await api(page)).id, null);
    await close();
    await page.evaluate(() => {
      window.answer = "granted";
    });
    await settings();
    await enable();
    await page.getByText("Отключить на устройстве").waitFor();
    await close();
    const { id, key } = await api(page);
    assert.ok(id);
    assert.equal(key, pair.publicKey);
    const subscribe = { action: "subscribe", key, subscription };
    assert.equal((await api(page, subscribe)).id, id);
    await api(sender, subscribe, 409);
    await api(
      page,
      {
        ...subscribe,
        subscription: { ...subscription, endpoint: "https://example.org/test" },
      },
      400,
    );
    await api(
      page,
      {
        ...subscribe,
        subscription: { ...subscription, expirationTime: Date.now() - 1 },
      },
      400,
    );
    await sender.getByLabel("Найти по имени").fill("recipient");
    await sender.getByTitle("Открыть диалог").click();
    await sender.locator("h2").filter({ hasText: "recipient" }).waitFor();
    const room = (
      await sql.query("SELECT id FROM aether.rooms WHERE a IS NOT NULL")
    ).rows[0].id;
    const send = async (text) => {
      await sender.getByLabel("Сообщение", { exact: true }).fill(text);
      const posted = sender.waitForResponse(
        (r) => r.url() === origin + "/api/rtc/send",
      );
      await sender.getByTitle("Отправить", { exact: true }).click();
      const response = await posted;
      assert.ok(response.ok());
      return response.request().postDataJSON();
    };
    const worker = ctx.serviceWorkers()[0];
    await worker.evaluate(() => {
      self.shown = [];
      self.registration.showNotification = async (title, options) =>
        self.shown.push({ title, ...options });
      self.clients.openWindow = async (url) => {
        self.opened = url;
      };
    });
    await page.close();
    assert.equal(ctx.pages().length, 0);
    const message = await send("Secret message in private chat");
    await until(async () => (await requests()).length === 1);
    const [req] = await requests();
    const [, token, publicKey] = req.authorization.match(
      /^vapid t=([^,]+), k=(.+)$/,
    );
    assert.equal(publicKey, pair.publicKey);
    const verifyKey = await crypto.subtle.importKey(
      "raw",
      Buffer.from(publicKey, "base64url"),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const { payload: claims } = await jwtVerify(token, verifyKey, {
      algorithms: ["ES256"],
      audience: "https://fcm.googleapis.com",
    });
    assert.equal(claims.sub, "mailto:tests@example.org");
    const unpack = (req) =>
      JSON.parse(
        ece
          .decrypt(Buffer.from(req.body, "base64"), {
            version: "aes128gcm",
            privateKey: receiver,
            authSecret,
          })
          .toString(),
      );
    const payload = unpack(req);
    assert.deepEqual(payload, { event: payload.event, room, device: id });
    assert.match(payload.event, /^[a-f0-9-]{36}$/);
    const repeat = await sender.request.post(origin + "/api/rtc/send", {
      data: message,
    });
    assert.equal(repeat.status(), 200);
    const dispatch = async (data) =>
      worker.evaluate(async (value) => {
        const event = new PushEvent("push", { data: JSON.stringify(value) });
        let done;
        event.waitUntil = (p) => {
          done = p;
        };
        self.dispatchEvent(event);
        await done;
        return self.shown;
      }, data);
    assert.equal(
      (await dispatch({ ...payload, device: crypto.randomUUID() })).length,
      0,
    );
    const shown = await dispatch(payload);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].title, "Aether");
    assert.equal(shown[0].body, "Новое сообщение");
    assert.equal((await dispatch(payload)).length, 1);
    const click = () =>
      worker.evaluate(async () => {
        const event = new Event("notificationclick");
        event.notification = { data: self.shown[0].data, close() {} };
        let done;
        event.waitUntil = (p) => {
          done = p;
        };
        self.dispatchEvent(event);
        await done;
        return self.opened;
      });
    const link = await click();
    assert.equal(link, "/messenger#chat=" + room);
    page = await ctx.newPage();
    await page.goto(origin + link);
    await page.getByText("Secret message in private chat").waitFor();
    await page.locator(".row").filter({ hasText: "Общий чат" }).click();
    await page.locator("h2").filter({ hasText: "Общий чат" }).waitFor();
    // A notification click with an existing tab reuses that tab.
    await click();
    await page.locator("h2").filter({ hasText: "originator" }).waitFor();
    await page.locator(".row").filter({ hasText: "Общий чат" }).click();
    await page.locator("h2").filter({ hasText: "Общий чат" }).waitFor();
    await settings();
    const toggle = page.getByLabel("Уведомления от originator");
    await toggle.click();
    await page.getByText("Уведомления диалога отключены.").waitFor();
    await send("Muted");
    assert.equal((await requests()).length, 1);
    assert.equal(
      (await sql.query("SELECT * FROM aether.push_jobs")).rowCount,
      0,
    );
    await until(
      async () => (await toggle.getAttribute("aria-pressed")) === "false",
    );
    await toggle.click();
    await page.getByText("Уведомления диалога разрешены.").waitFor();
    await close();
    await status(503);
    await send("Retry");
    await until(async () => (await requests()).length === 2);
    await until(
      async () =>
        (
          await sql.query(
            "SELECT * FROM aether.push_jobs WHERE attempts=1 AND due<now()+interval '40 seconds'",
          )
        ).rowCount === 1,
    );
    await status(201);
    await sql.query("UPDATE aether.push_jobs SET due=now()");
    const results = await Promise.all([drain(), drain()]);
    assert.ok(results.every((r) => r.ok));
    const jobs = await requests();
    assert.equal(jobs.length, 3);
    assert.deepEqual(unpack(jobs[1]), unpack(jobs[2]));
    // A delayed job must be discarded if the user mutes the DM before retry.
    await status(503);
    await send("Mute before retry");
    await until(async () => (await requests()).length === 4);
    await api(page, { action: "mute", room, muted: true });
    assert.equal(
      (await sql.query("SELECT * FROM aether.push_jobs")).rowCount,
      0,
    );
    await api(page, { action: "mute", room, muted: false });
    await status(410);
    await send("Expired");
    await until(async () => !(await api(page)).id);
    await page.evaluate(() => {
      window.answer = "granted";
    });
    await settings();
    await enable();
    await page.getByText("Отключить на устройстве").click();
    await page.getByText("Включить на устройстве").waitFor();
    assert.equal((await api(page)).id, null);
    await enable();
    await page.getByText("Отключить на устройстве").waitFor();
    await close();
    const active = await api(page);
    assert.ok(active.id && active.id !== id);
    page.on("dialog", (d) => d.accept());
    await page.getByTitle("Выйти", { exact: true }).click();
    await page.getByText("Зарегистрироваться").waitFor();
    assert.equal(
      (await sql.query("SELECT * FROM aether.push_subscriptions")).rowCount,
      0,
    );
    assert.equal(
      (
        await dispatch({
          ...payload,
          device: active.id,
          event: crypto.randomUUID(),
        })
      ).length,
      1,
    );
  },
);
