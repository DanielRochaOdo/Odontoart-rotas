import { createApp } from "./app.js";
import { config } from "./config.js";
import { createDatabasePool } from "./database.js";
import { loadMigrationManifest } from "./migrationManifest.js";
import { startErpSyncWorker } from "./erpSyncWorker.js";
import { requireOdontoartToken } from "./routes/odontoartErp.js";

const database = createDatabasePool();
const app = createApp(database);

try {
  const migrationTable = await database.query<{ exists: boolean }>(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists",
  );
  if (!migrationTable.rows[0].exists) {
    throw new Error("Migration history is missing. Apply the recorded migrations before starting the API.");
  }

  const [manifest, appliedResult] = await Promise.all([
    loadMigrationManifest(),
    database.query<{ name: string; checksum: string }>(
      "SELECT name, checksum FROM public.schema_migrations ORDER BY name",
    ),
  ]);
  const expected = new Map(manifest.map(({ name, checksum }) => [name, checksum]));
  const applied = new Map(appliedResult.rows.map(({ name, checksum }) => [name, checksum]));

  for (const [name, checksum] of expected) {
    if (applied.get(name) !== checksum) {
      throw new Error(`Database migration ${name} is missing or its checksum differs. Run the migration service before starting the API.`);
    }
  }
  for (const name of applied.keys()) {
    if (!expected.has(name)) {
      throw new Error(`Database contains unknown migration ${name}; reconcile the migration files before starting the API.`);
    }
  }
} catch (error) {
  await database.end();
  throw error;
}

database.on("error", (error) => {
  app.log.error({ err: error }, "Unexpected idle PostgreSQL client error");
});

await app.listen({ host: config.HOST, port: config.PORT });
const syncWorker = startErpSyncWorker(requireOdontoartToken(process.env.ODONTOART_TOKEN), app.log);
void syncWorker.done.catch((error) => {
  app.log.fatal({ err: error }, "Sync worker stopped unexpectedly; restarting API to recover persisted work");
  process.exit(1);
});

const shutdown = async (signal: NodeJS.Signals) => {
  app.log.info({ signal }, "Shutting down API");

  try {
    await app.close();
    await syncWorker.stop();
    await database.end();
  } catch (error) {
    app.log.error({ err: error, signal }, "API shutdown failed");
    process.exitCode = 1;
  }
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
