import EmbeddedPostgres from "embedded-postgres";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { migrate } from "./migrate.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";

export async function database(root, port) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const secret = resolve(root, "secret");
  if (!existsSync(secret))
    writeFileSync(secret, randomBytes(32).toString("hex"), {
      flag: "wx",
      mode: 0o600,
    });
  const password = readFileSync(secret, "utf8");
  const db = new EmbeddedPostgres({
    databaseDir: resolve(root, "pg"),
    port,
    user: "postgres",
    password,
    authMethod: "scram-sha-256",
    autoRehydrateSymlinks: true,
    initdbFlags: ["--encoding=UTF8"],
    postgresFlags: ["-h", "127.0.0.1", "-k", resolve(root)],
    onLog: () => {},
  });
  if (!existsSync(resolve(root, "pg/PG_VERSION"))) await db.initialise();
  await db.start();
  const url =
    "postgres://postgres:" + password + "@127.0.0.1:" + port + "/postgres";
  await migrate(url);
  return { db, url };
}
export function serve(command, port, url, listen = true, overrides = {}) {
  return spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      command,
      "-H",
      "127.0.0.1",
      "-p",
      String(port),
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        DATABASE_URL: url,
        LISTEN_DATABASE_URL: listen ? url : "",
        APP_ORIGIN: "",
        NEXT_TELEMETRY_DISABLED: "1",
        ...overrides,
      },
    },
  );
}
if (process.argv[2] === "dev" || process.argv[2] === "start") {
  const { url, db } = await database(".aether-local", 55432);
  const app = serve(process.argv[2], 3000, url);
  await once(app, "exit");
  await db.stop();
  process.exitCode = app.exitCode ?? 1;
}
