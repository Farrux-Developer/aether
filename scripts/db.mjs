import { migrate } from "./migrate.mjs";
await migrate(process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL);
console.log("Database up to date");
