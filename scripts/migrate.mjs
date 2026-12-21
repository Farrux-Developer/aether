import { readFile, readdir } from "node:fs/promises";
import { Client } from "pg";

export async function migrate(connectionString) {
  if (!connectionString)
    throw new Error("Set DATABASE_URL before running migrations");
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('aether:migrations'))",
    );
    await client.query("CREATE SCHEMA IF NOT EXISTS aether");
    await client.query(
      "CREATE TABLE IF NOT EXISTS aether.migrations (name text PRIMARY KEY)",
    );
    await client.query("REVOKE ALL ON aether.migrations FROM PUBLIC");
    const dir = new URL("../db/", import.meta.url);
    for (const file of (await readdir(dir))
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      const result = await client.query(
        "INSERT INTO aether.migrations VALUES ($1) ON CONFLICT DO NOTHING",
        [file],
      );
      if (result.rowCount)
        await client.query(await readFile(new URL(file, dir), "utf8"));
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}
