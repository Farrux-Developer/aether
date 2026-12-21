import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { database, serve } from "../scripts/local.mjs";

const port = 3465;
const origin = "http://127.0.0.1:" + port;
async function signup(page, name) {
  await page.getByText("Зарегистрироваться").click();
  await page.getByPlaceholder("username").fill(name);
  await page.getByPlaceholder("От 12 символов").fill("only-test-password");
  await page.getByText("Создать аккаунт").click();
  await page.locator("h2").filter({ hasText: "Общий чат" }).waitFor();
}
async function send(page, text) {
  await page.getByLabel("Сообщение", { exact: true }).fill(text);
  await page.getByTitle("Отправить", { exact: true }).click();
  await page.getByText(text, { exact: true }).waitFor();
}
async function persisted(page, prefix, count) {
  await page.waitForFunction(
    async ({ prefix, count }) => {
      const req = indexedDB.open("aether-device");
      return new Promise((resolve) => {
        req.onsuccess = () => {
          const db = req.result;
          const keys = db.transaction("data").objectStore("data").getAllKeys();
          keys.onsuccess = () => {
            db.close();
            resolve(
              keys.result.filter((x) => x.startsWith(prefix)).length === count,
            );
          };
        };
      });
    },
    { prefix, count },
  );
}
async function compareCodes(a, b, changed = false) {
  const codes = await Promise.all(
    [a, b].map(async (p) => {
      await p.evaluate(() => window.dispatchEvent(new Event("focus")));
      await p
        .getByText(
          changed ? "Ключи устройств изменились" : /Сквозное шифрование/,
        )
        .click();
      if (changed)
        assert.ok(
          await p.getByLabel("Сообщение", { exact: true }).isDisabled(),
        );
      return p.getByTestId("security-code").textContent();
    }),
  );
  assert.ok(codes[0]);
  assert.equal(codes[0], codes[1]);
  for (const p of [a, b]) {
    await p.getByText("Коды совпадают").click();
    await p.getByText("Код безопасности сверен").waitFor();
  }
  return codes[0];
}
test(
  "Aether offline and encrypted DMs on Chromium",
  { timeout: 120000 },
  async (t) => {
    const dir = await mkdtemp(".aether-test-");
    const { db, url } = await database(dir, 55435);
    const server = serve("start", port, url);
    let browser, context;
    t.after(async () => {
      await context?.close();
      await browser?.close();
      if (server.exitCode === null) {
        const exit = once(server, "exit");
        server.kill();
        await exit;
      }
      await db.stop();
      await rm(dir, { recursive: true, force: true });
    });
    const executablePath = process.env.CHROMIUM_PATH || "/usr/bin/chromium";
    browser = await chromium.launch({ executablePath });
    const errors = [];
    async function launch(offline) {
      context = await chromium.launchPersistentContext(dir + "/profile", {
        executablePath,
        offline,
      });
      context.setDefaultTimeout(12000);
      context.on("page", (p) =>
        p.on("pageerror", (e) => errors.push(e.message)),
      );
    }
    await launch(false);
    const open = async (path = "/") => {
      const p = await context.newPage();
      await p.goto(origin + path);
      return p;
    };
    for (let i = 0; i < 80; i++) {
      if ((await fetch(origin + "/api/health").catch(() => null))?.ok) break;
      await sleep(100);
    }
    const policies = await Promise.all(
      ["/", "/messenger"].map(async (path) => {
        const response = await fetch(origin + path);
        const csp = response.headers.get("content-security-policy");
        const script = csp.match(/script-src ([^;]+)/)[1];
        assert.ok(!script.includes("unsafe-inline"));
        const nonce = script.match(/'nonce-([^']+)'/)[1];
        assert.ok((await response.text()).includes('nonce="' + nonce + '"'));
        return nonce;
      }),
    );
    assert.notEqual(...policies);
    let page = await open();
    await signup(page, "first_user");
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    const manifest = await (
      await fetch(origin + "/manifest.webmanifest")
    ).json();
    assert.equal(manifest.display, "standalone");
    assert.ok(manifest.icons.some((icon) => icon.sizes === "512x512"));
    const friend = await browser.newPage();
    friend.setDefaultTimeout(10000);
    await friend.goto(origin);
    await signup(friend, "second_user");
    await page.getByLabel("Найти по имени").fill("second_user");
    await page.getByTitle("Открыть диалог").click();
    await page.locator("h2").filter({ hasText: "second_user" }).waitFor();
    const sent = page.waitForRequest(
      (r) => r.url() === origin + "/api/rtc/send" && r.method() === "POST",
    );
    await send(page, "До отключения");
    const payload = (await sent).postDataJSON();
    assert.equal(payload.kind, "encrypted");
    assert.equal(typeof payload.packet, "string");
    assert.ok(!("body" in payload));
    assert.ok(!JSON.stringify(payload).includes("До отключения"));
    await page
      .locator("article:not(.pending)")
      .getByText("До отключения")
      .waitFor();
    await friend
      .locator(".row .truncate")
      .filter({ hasText: "first_user" })
      .click();
    await friend.getByText("До отключения").waitFor();
    const initialCode = await compareCodes(page, friend);
    await persisted(page, "history:", 2);
    const cacheUrls = await page.evaluate(async () => {
      const urls = [];
      for (const id of await caches.keys())
        for (const request of await (await caches.open(id)).keys())
          urls.push(request.url);
      return urls;
    });
    assert.ok(cacheUrls.some((url) => url.includes("/_next/static/")));
    assert.ok(!cacheUrls.some((url) => url.includes("/api/")));
    await context.setOffline(true);
    await page.getByRole("status").waitFor();
    await send(page, "В очереди один");
    await send(page, "В очереди два");
    await persisted(page, "send:", 2);
    await page
      .getByLabel("Сообщение", { exact: true })
      .fill("Черновик для личного чата");
    await page.locator(".row").filter({ hasText: "Общий чат" }).click();
    await page.getByLabel("Сообщение", { exact: true }).fill("Общий черновик");
    await persisted(page, "draft:", 2);
    await page.locator(".row").filter({ hasText: "second_user" }).click();
    await page.locator("h2").filter({ hasText: "second_user" }).waitFor();
    assert.ok(
      await page.evaluate(async () => {
        const db = await new Promise((resolve) => {
          const r = indexedDB.open("aether-device");
          r.onsuccess = () => resolve(r.result);
        });
        const read = (table, key) =>
          new Promise((resolve) => {
            const store = db.transaction(table).objectStore(table);
            const req = key ? store.get(key) : store.getAll();
            req.onsuccess = () => resolve(req.result);
          });
        const active = await read("meta", "active");
        const values = await read("data");
        db.close();
        return (
          active.key.extractable === false &&
          values.length > 0 &&
          values.every(
            (box) =>
              box.iv.byteLength === 12 && box.data instanceof ArrayBuffer,
          )
        );
      }),
    );
    await context.close();
    await launch(true);
    await send(friend, "Входящее без сети");
    page = await open("/messenger");
    await page.getByText("До отключения").waitFor();
    await page.getByText("Код безопасности сверен").waitFor();
    await page.locator("article.pending").nth(1).waitFor();
    assert.equal(await page.locator("article.pending").count(), 2);
    assert.equal(
      await page.getByLabel("Сообщение", { exact: true }).inputValue(),
      "Черновик для личного чата",
    );
    await page.locator(".row").filter({ hasText: "Общий чат" }).click();
    assert.equal(
      await page.getByLabel("Сообщение", { exact: true }).inputValue(),
      "Общий черновик",
    );
    await page.locator(".row").filter({ hasText: "second_user" }).click();
    const secondTab = await open();
    await secondTab.getByText("В очереди один", { exact: true }).waitFor();
    if (process.env.OFFLINE_SCREENSHOT)
      await page.screenshot({ path: process.env.OFFLINE_SCREENSHOT });
    await context.setOffline(false);
    await page.getByText("Входящее без сети").waitFor();
    await friend.getByText("В очереди два", { exact: true }).waitFor();
    await persisted(page, "send:", 0);
    assert.deepEqual(await friend.locator("article p").allTextContents(), [
      "До отключения",
      "Входящее без сети",
      "В очереди один",
      "В очереди два",
    ]);
    await secondTab.close();
    // A persistent browser can also reopen the tab from the previous process.
    for (const other of context.pages())
      if (other !== page) await other.close();

    // Lose a response after COMMIT. A retry must reuse the same client ID.
    await page.evaluate(() => {
      window.attempts = [];
      const fetchOriginal = window.fetch;
      window.fetch = async (...args) => {
        const response = await fetchOriginal(...args);
        if (args[0] === "/api/rtc/send" && response.ok) {
          window.attempts.push(JSON.parse(args[1].body).clientId);
          if (window.attempts.length === 1)
            throw new TypeError("Test lost response");
          window.fetch = fetchOriginal;
        }
        return response;
      };
    });
    await send(page, "Потерянный ответ");
    await friend.getByText("Потерянный ответ").waitFor();
    await persisted(page, "send:", 0);
    const attempts = await page.evaluate(() => window.attempts);
    assert.ok(attempts.length >= 2);
    assert.equal(new Set(attempts).size, 1);
    assert.equal(await friend.getByText("Потерянный ответ").count(), 1);

    await context.setOffline(true);
    await send(page, "После блокировки");
    await friend.getByTitle("Заблокировать", { exact: true }).click();
    await friend.getByTitle("Разблокировать").waitFor();
    await context.setOffline(false);
    await page.locator("article.pending").getByText("Удалить").waitFor();
    await friend.getByTitle("Разблокировать").click();
    await friend.getByTitle("Заблокировать", { exact: true }).waitFor();
    await page.locator("article.pending").getByText("Повторить").click();
    await friend.getByText("После блокировки").waitFor();
    await persisted(page, "send:", 0);
    await page.getByTitle("Устройства").click();
    await page.getByText("Создать копию ключей").click();
    const code = await page.getByTestId("backup-code").textContent();
    const href = await page
      .getByText("Скачать файл ключей")
      .getAttribute("href");
    const file = decodeURIComponent(href.split(",")[1]);
    assert.equal(file.split(".").length, 5);
    assert.ok(!file.includes(code));
    await page.getByTitle("Закрыть", { exact: true }).click();

    const extra = await browser.newPage();
    extra.setDefaultTimeout(12000);
    extra.on("pageerror", (e) => errors.push(e.message));
    await extra.goto(origin);
    await extra.getByPlaceholder("username").fill("first_user");
    await extra.getByPlaceholder("От 12 символов").fill("only-test-password");
    await extra.getByRole("button", { name: "Войти", exact: true }).click();
    await extra
      .locator(".row .truncate")
      .filter({ hasText: "second_user" })
      .click();
    await extra.getByText("Нет ключа для этой части истории").first().waitFor();
    assert.equal(await extra.getByText("До отключения").count(), 0);
    await extra.getByTitle("Устройства").click();
    await extra.getByLabel("Файл ключей").setInputFiles({
      name: "archive.jwe",
      mimeType: "application/octet-stream",
      buffer: Buffer.from(file),
    });
    await extra.getByPlaceholder("Код восстановления").fill("x".repeat(43));
    await extra.getByText("Восстановить ключи").click();
    await extra.getByText("Проверьте код, файл и аккаунт.").waitFor();
    await extra.getByPlaceholder("Код восстановления").fill(code);
    await extra.getByText("Восстановить ключи").click();
    await extra.getByText("Ключи восстановлены").waitFor();
    await extra.getByTitle("Закрыть", { exact: true }).click();
    await extra.getByText("До отключения").waitFor();
    assert.notEqual(initialCode, await compareCodes(page, friend, true));
    await send(friend, "Для обоих устройств");
    await page.getByText("Для обоих устройств").waitFor();
    await extra.getByText("Для обоих устройств").waitFor();
    await page.getByTitle("Устройства").click();
    await page.getByText("Завершить сеанс", { exact: true }).click();
    await page
      .getByText("Завершить сеанс", { exact: true })
      .waitFor({ state: "detached" });
    await page.getByTitle("Закрыть", { exact: true }).click();
    await extra.evaluate(() => window.dispatchEvent(new Event("focus")));
    await extra.getByText("Зарегистрироваться").waitFor();
    await persisted(extra, "", 0);
    await extra.close();
    assert.equal(initialCode, await compareCodes(page, friend, true));
    await send(page, "После отзыва");
    await friend.getByText("После отзыва").waitFor();
    await persisted(page, "send:", 0);
    page.once("dialog", (d) => d.accept());
    await page.getByTitle("Выйти", { exact: true }).click();
    await page.getByText("Зарегистрироваться").waitFor();
    await persisted(page, "", 0);
    await signup(page, "third_user");
    assert.equal(
      await page
        .locator(".row .truncate")
        .filter({ hasText: "second_user" })
        .count(),
      0,
    );
    assert.equal(
      await page.getByLabel("Сообщение", { exact: true }).inputValue(),
      "",
    );
    await context.setOffline(true);
    page.once("dialog", (d) => d.accept());
    await page.getByTitle("Выйти", { exact: true }).click();
    await page.getByText("Зарегистрироваться").waitFor();
    await persisted(page, "", 0);
    await page.reload();
    await page.getByText("Зарегистрироваться").waitFor();
    await context.setOffline(false);
    await page.waitForFunction(
      async () => (await fetch("/api/auth/session")).status === 401,
    );
    assert.deepEqual(errors, []);
  },
);
