import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, firefox } from "playwright-core";
import { database, serve } from "../scripts/local.mjs";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

test("Sign in, chat and keyboard profile with static graphics", async (t) => {
  const dir = await mkdtemp(".aether-test-");
  const { db, url } = await database(dir, 55439);
  const server = serve("start", 3469, url);
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server.exitCode === null) {
      const done = once(server, "exit");
      server.kill();
      await done;
    }
    await db.stop();
    await rm(dir, { recursive: true, force: true });
  });
  browser =
    process.env.BROWSER === "firefox"
      ? await firefox.launch()
      : await chromium.launch({
          executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
          args: ["--enable-unsafe-swiftshader"],
        });
  const errors = [];
  const site = "http://127.0.0.1:3469";
  const shot = async (page, name) => {
    if (process.env.UI_SHOTS)
      await page.screenshot({
        path: process.env.UI_SHOTS + "/" + name + ".png",
      });
  };
  for (let i = 0; i < 60; i++) {
    if (
      await fetch(site)
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await sleep(250);
  }
  for (const width of [1240, 360]) {
    const mobile = width < 740;
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      reducedMotion: mobile ? "reduce" : "no-preference",
    });
    page.on("pageerror", (e) => errors.push(e.message));
    if (mobile)
      await page.addInitScript(() => {
        HTMLCanvasElement.prototype.getContext = () => null;
      });
    await page.goto(site);
    await page.getByText("Зарегистрироваться").waitFor();
    await page.mouse.move(220, 300);
    await sleep(1100);
    await shot(page, "entry" + width);
    if (!mobile) {
      console.log(
        "WebGL drawn",
        await page
          .locator("canvas")
          .evaluate((c) => !!c.getContext("webgl")?.getParameter(35725)),
      );
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(
        await page
          .locator("button.primary")
          .evaluate((b) => getComputedStyle(b).transitionDuration),
        "0s",
      );
    }
    await page.getByText("Зарегистрироваться").click();
    await page.getByPlaceholder("username").fill("aster" + width);
    await page.getByPlaceholder("От 12 символов").fill("only-test-password");
    await page.keyboard.press("Enter");
    await page.locator("h2").filter({ hasText: "Общий чат" }).waitFor();
    await shot(page, "chat" + width);
    if (mobile) await page.getByTitle("Диалоги").click();
    const profile = page.getByTitle("Мой профиль");
    await profile.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "Мой профиль" }).waitFor();
    await shot(page, "profile" + width);
    await page.keyboard.press("Escape");
    await page.locator("dialog").waitFor({ state: "hidden" });
    assert.ok(await profile.evaluate((b) => document.activeElement === b));
    if (mobile) await page.keyboard.press("Escape");
    await page.getByLabel("Сообщение", { exact: true }).fill("Привет, Aether!");
    await page.keyboard.press("Enter");
    await page.getByText("Привет, Aether!", { exact: true }).first().waitFor();
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.close();
  }
  assert.deepEqual(errors, []);
});
