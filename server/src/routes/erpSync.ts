import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { getSyncRun, getSyncScope, runQuery, startSyncRun, SyncRequestError, writeSyncLog } from "../erpSyncService.js";
import { requireAuthenticatedUser, requireSameOrigin, type AuthenticatedAccount } from "./auth.js";

const startSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("all") }).strict(),
  z.object({ mode: z.literal("selected"), codes: z.array(z.string().trim().min(1).max(500)).min(1).max(1000) }).strict(),
  z.object({ mode: z.literal("retry"), source_run_id: z.uuid() }).strict(),
]);
const pageSchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20), offset: z.coerce.number().int().min(0).default(0) }).strict();
const runParams = z.object({ runId: z.uuid() });
const itemParams = runParams.extend({ itemId: z.uuid() });
const itemColumns = "id, run_id, codigo, company_name, cardinality(company_ids) AS company_count, status, updated_companies, changed_adjustments, warning_count, error_message, started_at, finished_at";
type SyncRequest = FastifyRequest & { syncAccount: AuthenticatedAccount };

export const registerErpSyncRoutes = (app: FastifyInstance, database: Pool) => {
  app.register(async (sync) => {
    sync.decorateRequest("syncAccount", null);
    sync.addHook("preHandler", async (request, reply) => {
      if (request.method !== "GET" && !requireSameOrigin(request, reply)) return;
      const account = await requireAuthenticatedUser(request, reply, database);
      if (!account) return;
      if (account.role !== "ADMIN") {
        await writeSyncLog(database, account.id, "access", "denied", { role: account.role, path: request.url });
        return reply.code(403).send({ code: "ERP_SYNC_FORBIDDEN", message: "O módulo Sync é exclusivo do administrador." });
      }
      (request as SyncRequest).syncAccount = account;
    });
    sync.setErrorHandler((error, request, reply) => {
      if (error instanceof SyncRequestError) return reply.code(error.status).send({ code: error.code, message: error.message });
      request.log.error({ err: error, userId: (request as SyncRequest).syncAccount?.id }, "Sync request failed");
      return reply.code(500).send({ code: "SYNC_FAILED", message: `Não foi possível concluir a operação do Sync. Referência: ${request.id}.` });
    });

    sync.get("/overview", async () => {
      const [scope, latest] = await Promise.all([getSyncScope(database), database.query(`${runQuery} ORDER BY r.started_at DESC, r.id DESC LIMIT 1`)]);
      return { scope, latest: latest.rows[0] ?? null };
    });
    sync.post("/runs", async (request, reply) => {
      const parsed = startSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ code: "SYNC_INVALID_SELECTION", message: "Informe uma seleção válida para sincronizar.", details: parsed.error.issues });
      const account = (request as SyncRequest).syncAccount;
      const run = await startSyncRun(database, { id: account.id, name: account.display_name ?? account.nome ?? account.email }, parsed.data);
      return reply.code(202).send({ run });
    });
    sync.get("/runs", async (request, reply) => {
      const page = pageSchema.safeParse(request.query);
      if (!page.success) return reply.code(400).send({ code: "SYNC_INVALID_PAGE", message: "Paginação inválida." });
      const [runs, count] = await Promise.all([
        database.query(`${runQuery} ORDER BY r.started_at DESC, r.id DESC LIMIT $1 OFFSET $2`, [page.data.limit, page.data.offset]),
        database.query<{ total: number }>("SELECT count(*)::int AS total FROM public.erp_sync_runs"),
      ]);
      return { runs: runs.rows, total: count.rows[0].total };
    });
    sync.get("/runs/:runId", async (request, reply) => {
      const params = runParams.safeParse(request.params);
      if (!params.success) return reply.code(400).send({ code: "SYNC_INVALID_RUN", message: "Execução inválida." });
      return { run: await getSyncRun(database, params.data.runId) };
    });
    sync.get("/runs/:runId/items", async (request, reply) => {
      const params = runParams.safeParse(request.params);
      const page = pageSchema.safeParse(request.query);
      if (!params.success || !page.success) return reply.code(400).send({ code: "SYNC_INVALID_ITEMS", message: "Execução ou paginação inválida." });
      const run = await getSyncRun(database, params.data.runId);
      const items = await database.query(`SELECT ${itemColumns} FROM public.erp_sync_run_items WHERE run_id = $1::uuid ORDER BY codigo, id LIMIT $2 OFFSET $3`, [run.id, page.data.limit, page.data.offset]);
      return { run, items: items.rows, total: run.total_codes };
    });
    sync.get("/runs/:runId/items/:itemId", async (request, reply) => {
      const params = itemParams.safeParse(request.params);
      if (!params.success) return reply.code(400).send({ code: "SYNC_INVALID_ITEM", message: "Resultado inválido." });
      const result = await database.query(`SELECT ${itemColumns}, details FROM public.erp_sync_run_items WHERE id = $1::uuid AND run_id = $2::uuid`, [params.data.itemId, params.data.runId]);
      if (!result.rows[0]) return reply.code(404).send({ code: "SYNC_ITEM_NOT_FOUND", message: "Resultado não encontrado." });
      return { item: result.rows[0] };
    });
  }, { prefix: "/api/erp-sync" });
};
