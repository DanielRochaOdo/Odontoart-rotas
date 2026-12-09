import { setTimeout as delay } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { createDatabasePool } from "./database.js";
import { applySyncItem, claimSyncItem, failSyncItem, recoverInterruptedSync } from "./erpSyncService.js";
import { fetchOdontoartCompany } from "./odontoartErpClient.js";

// One leader across API replicas; one additional connection for transactions.
// Pending work survives restarts. Interrupted codes are explicitly failed and
// can only be retried through the Admin action, never silently replayed.
export const startErpSyncWorker = (token: string, logger: FastifyBaseLogger) => {
  const database = createDatabasePool(2, "odontoart-erp-sync");
  let stopping = false;
  let wake: (() => void) | undefined;
  const pause = () => new Promise<void>((resolve) => {
    const timer = setTimeout(() => { wake = undefined; resolve(); }, 1500);
    wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
  });
  database.on("error", (error) => logger.error({ err: error }, "Sync worker database connection failed"));
  const done = (async () => {
    const leader = await database.connect();
    let locked = false;
    try {
      while (!stopping) {
        if (!locked) {
          const result = await leader.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(742190312) AS locked");
          locked = result.rows[0].locked;
          if (!locked) { await pause(); continue; }
          const interrupted = await recoverInterruptedSync(database);
          if (interrupted) logger.warn({ interrupted }, "Interrupted Sync codes marked failed; pending codes will continue");
        }
        // Verify that the leader connection is still alive before each claim.
        await leader.query("SELECT 1");
        const item = await claimSyncItem(database);
        if (!item) { await pause(); continue; }
        try {
          const payload = item.company_ids.length ? await fetchOdontoartCompany(token, item.codigo) : null;
          await applySyncItem(database, item, payload);
        } catch (error) {
          logger.error({ err: error, runId: item.run_id, codigo: item.codigo }, "Sync code failed");
          await failSyncItem(database, item, error instanceof Error ? error.message : String(error));
        }
        // Keep ERP requests sequential and paced independently of browser tabs.
        if (!stopping) await delay(150);
      }
    } finally {
      try { if (locked) await leader.query("SELECT pg_advisory_unlock(742190312)"); }
      finally { leader.release(); await database.end(); }
    }
  })();
  return { done, stop: async () => { stopping = true; wake?.(); await done; } };
};
