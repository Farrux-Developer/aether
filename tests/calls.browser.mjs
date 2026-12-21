import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import { chromium } from "playwright-core";
import { database, serve } from "../scripts/local.mjs";

const port = 3468,
  origin = "http://127.0.0.1:" + port;
const button = (p, title) => p.getByTitle(title, { exact: true });
const live = (p) => p.locator(".live-call");
const ring = (p) => p.locator(".ringing");
async function until(fn) {
  for (let i = 0; i < 120; i++) {
    if (await fn()) return;
    await sleep(150);
  }
  assert.fail("Timeout: " + fn.toString());
}
async function stop(server) {
  if (server && server.exitCode === null && !server.signalCode) {
    const exit = once(server, "exit");
    server.kill();
    await exit;
  }
}
async function signup(p, name) {
  await p.goto(origin);
  await p.getByText("Зарегистрироваться").click();
  await p.getByPlaceholder("username").fill(name);
  await p.getByPlaceholder("От 12 символов").fill("only-test-password");
  await p.getByText("Создать аккаунт").click();
  await p.locator("h2").filter({ hasText: "Общий чат" }).waitFor();
}
async function chat(p, name) {
  await p.getByLabel("Найти по имени").fill(name);
  await button(p, "Открыть диалог").click();
  await p.locator("h2").filter({ hasText: name }).waitFor();
  await until(() => button(p, "Аудиозвонок").isEnabled());
}
async function connected(p, video) {
  await live(p).getByText("На связи", { exact: true }).waitFor();
  await p.waitForFunction(async (video) => {
    const pc = window.connections.at(-1);
    if (!pc || pc.connectionState !== "connected") return false;
    const stats = Array.from((await pc.getStats()).values());
    const received = stats.filter(
      (s) => s.type === "inbound-rtp" && s.bytesReceived > 0,
    );
    return (
      received.some((s) => s.kind === "audio") &&
      (!video || received.some((s) => s.kind === "video"))
    );
  }, video);
}
async function released(p) {
  await p.waitForFunction(
    () =>
      window.tracks.every((t) => t.readyState === "ended") &&
      window.connections.every((pc) => pc.connectionState === "closed"),
  );
}
test(
  process.env.TEST_NO_ROUTE === "1"
    ? "No usable ICE route releases the microphone and camera"
    : "1:1 calls, tab ownership, ICE restart and history",
  { timeout: 360000 },
  async (t) => {
    const dir = await mkdtemp(".aether-test-");
    const { db, url } = await database(dir, 55438);
    const sql = new Client({ connectionString: url });
    const turn = process.env.COTURN_PATH;
    let server, browser, relay;
    t.after(async () => {
      await browser?.close();
      await stop(server);
      await stop(relay);
      await sql.end();
      await db.stop();
      await rm(dir, { recursive: true, force: true });
    });
    await sql.connect();
    const secret = randomBytes(32).toString("hex");
    Object.assign(process.env, {
      TURN_HOST: "",
      TURN_SECRET: "",
      TURN_ONLY: "",
      TURN_TLS_HOST: "",
      TURN_TRANSPORT: "",
    });
    if (turn) {
      // Test-only relay bound exclusively to loopback. No external TURN service.
      relay = spawn(
        turn,
        [
          "-n",
          "--no-cli",
          "--no-tls",
          "--no-dtls",
          "--no-udp",
          "--no-multicast-peers",
          "--allow-loopback-peers",
          "--listening-ip=127.0.0.1",
          "--relay-ip=127.0.0.1",
          "--listening-port=3498",
          "--min-port=49740",
          "--max-port=49799",
          "--realm=aether.test",
          "--use-auth-secret",
          "--static-auth-secret=" + secret,
          "--relay-threads=1",
          "--pidfile=" + dir + "/turn.pid",
          "--log-file=stdout",
        ],
        { stdio: "ignore" },
      );
      await sleep(500);
      assert.equal(relay.exitCode, null);
      Object.assign(process.env, {
        TURN_HOST: "127.0.0.1:3498",
        TURN_SECRET: secret,
        TURN_ONLY: "1",
        TURN_TRANSPORT: "tcp",
      });
    }
    server = serve("start", port, url);
    await until(
      async () => (await fetch(origin + "/api/health").catch(() => null))?.ok,
    );
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--host-resolver-rules=MAP stun.l.google.com ~NOTFOUND",
      ],
    });
    const errors = [];
    async function profile(name) {
      const ctx = await browser.newContext();
      ctx.setDefaultTimeout(35000);
      ctx.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
      await ctx.addInitScript(() => {
        if (location.protocol === "about:") return;
        window.tracks = [];
        window.connections = [];
        const get = navigator.mediaDevices.getUserMedia.bind(
          navigator.mediaDevices,
        );
        navigator.mediaDevices.getUserMedia = async (opts) => {
          const stream = await get({
            ...opts,
            video: opts.video
              ? { width: 320, height: 240, frameRate: 8 }
              : false,
          });
          window.tracks.push(...stream.getTracks());
          return stream;
        };
        const Peer = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends Peer {
          setConfiguration(config) {
            const old = this.getConfiguration().iceServers[0]?.username;
            super.setConfiguration(config);
            if (old && old !== config.iceServers[0]?.username)
              window.renewed = true;
          }
          constructor(config) {
            super(config);
            window.connections.push(this);
          }
        };
      });
      const page = await ctx.newPage();
      await signup(page, name);
      return page;
    }
    const a = await profile("alice"),
      b = await profile("bob"),
      c = await profile("charlie");
    const other = await b.context().newPage();
    await other.goto(origin);
    await other.locator("h2").filter({ hasText: "Общий чат" }).waitFor();
    await chat(a, "bob");
    await chat(c, "bob");
    const row = async () =>
      (
        await sql.query(
          "SELECT * FROM aether.calls WHERE ended_at IS NULL LIMIT 1",
        )
      ).rows[0];
    await button(a, "Видеозвонок").click();
    if (process.env.TEST_NO_ROUTE === "1") {
      assert.ok(!turn);
      await a.getByText(/Нет сетевого маршрута/).waitFor();
      await released(a);
      assert.equal(await row(), undefined);
      assert.deepEqual(errors, []);
      return;
    }
    await Promise.all([ring(b).waitFor(), ring(other).waitFor()]);
    const current = await row();
    assert.equal(current.status, "ringing");
    const unrelated = await c.request.post(origin + "/api/rtc/call", {
      data: {
        action: "accept",
        room: current.room,
        id: current.id,
        tab: crypto.randomUUID(),
      },
    });
    assert.equal(unrelated.status(), 404);
    await ring(b).getByText("С видео").click();
    await ring(other).waitFor({ state: "detached" });
    assert.equal(await other.evaluate(() => window.tracks.length), 0);
    await Promise.all([connected(a, true), connected(b, true)]);
    console.log("Video connected");
    if (turn) {
      for (const page of [a, b]) {
        const candidate = await page.evaluate(async () => {
          const stats = await window.connections.at(-1).getStats();
          const pair = Array.from(stats.values()).find(
            (s) =>
              s.type === "candidate-pair" &&
              s.nominated &&
              s.state === "succeeded",
          );
          const local = stats.get(pair.localCandidateId);
          return [local.candidateType, local.relayProtocol];
        });
        assert.deepEqual(candidate, ["relay", "tcp"]);
      }
      console.log("Both selected ICE candidates use TURN over TCP");
    }
    await button(a, "Выключить микрофон").click();
    await button(a, "Выключить камеру").click();
    assert.ok(await a.evaluate(() => window.tracks.every((t) => !t.enabled)));
    await button(a, "Включить микрофон").click();
    await button(a, "Включить камеру").click();
    await button(c, "Аудиозвонок").click();
    await c.getByText("Собеседник занят").waitFor();
    await released(c);
    const received = async (page) =>
      page.evaluate(async () => {
        const pc = window.connections.at(-1);
        return Array.from((await pc.getStats()).values())
          .filter((s) => s.type === "inbound-rtp")
          .reduce((n, s) => n + s.bytesReceived, 0);
      });
    const oldOffer = current.offer;
    await b.context().setOffline(true);
    await live(b).getByText("Восстанавливаем связь…").waitFor();
    await sleep(1000);
    await b.context().setOffline(false);
    await until(async () => {
      const call = await row();
      if (!call)
        throw Error(
          "Restart failed " +
            (await a.locator(".toast").allTextContents()) +
            " / " +
            (await b.locator(".toast").allTextContents()),
        );
      return call?.revision >= 2 && call.answer;
    });
    await Promise.all([connected(a, true), connected(b, true)]);
    assert.notEqual((await row()).offer, oldOffer);
    for (const p of [a, b]) {
      if (turn) assert.ok(await p.evaluate(() => window.renewed));
      const before = await received(p);
      await until(async () => (await received(p)) > before);
    }
    console.log("Reconnected after offline/online with a fresh offer");
    await button(b, "Завершить звонок").click();
    await Promise.all([released(a), released(b)]);
    assert.equal(await row(), undefined);
    await button(a, "Аудиозвонок").click();
    await ring(other).getByText("Ответить").click();
    await Promise.all([connected(a, false), connected(other, false)]);
    for (const p of [a, other]) {
      assert.deepEqual(
        await p.evaluate(() =>
          window.tracks
            .filter((t) => t.readyState === "live")
            .map((t) => t.kind),
        ),
        ["audio"],
      );
    }
    await button(a, "Завершить звонок").click();
    await Promise.all([released(a), released(other)]);
    await button(a, "Аудиозвонок").click();
    await ring(b).getByText("Отклонить").click();
    await a.getByText("Собеседник отклонил звонок").waitFor();
    await released(a);
    await button(a, "Аудиозвонок").click();
    await ring(b).waitFor();
    await sql.query(
      "UPDATE aether.calls SET created_at=now()-interval '45 seconds' WHERE status='ringing'",
    );
    await b.evaluate(() => window.dispatchEvent(new Event("focus")));
    await a.getByText("Нет ответа").waitFor();
    await released(a);
    await button(b, "История звонков").click();
    await b.getByText("Пропущенный", { exact: true }).waitFor();
    assert.equal(
      (
        await sql.query(
          "SELECT 1 FROM aether.calls WHERE offer IS NOT NULL OR answer IS NOT NULL",
        )
      ).rowCount,
      0,
    );
    const metrics = (await sql.query("SELECT * FROM aether.call_metrics")).rows;
    assert.equal(
      metrics.reduce((n, m) => n + Number(m.connected), 0),
      2,
    );
    console.log("Metrics: " + JSON.stringify(metrics));
    assert.deepEqual(errors, []);
  },
);
