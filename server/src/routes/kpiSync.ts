import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";
import { readKpiCodeHistory, readKpiMonthlyDashboard } from "../kpiMonthly.js";

const runIdSchema = z.object({ runId: z.uuid() }).strict();
const startBodySchema = z.object({
  period_start_date: z.iso.date(),
  period_end_date: z.iso.date(),
}).strict().superRefine((range, context) => {
  if (range.period_end_date < range.period_start_date) {
    context.addIssue({ code: "custom", path: ["period_end_date"], message: "A data final deve ser igual ou posterior à data inicial." });
    return;
  }
  const days = (Date.parse(`${range.period_end_date}T00:00:00Z`) - Date.parse(`${range.period_start_date}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > 366) context.addIssue({ code: "custom", path: ["period_end_date"], message: "O período consultado não pode ultrapassar 366 dias." });
});
const rowsQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(1_000).default(1_000),
}).strict();
const monthlyQuerySchema = z.object({
  competence: z.iso.date(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(1_000).default(1_000),
}).strict().superRefine(({ competence }, context) => {
  if (!competence.endsWith("-01")) context.addIssue({ code: "custom", path: ["competence"], message: "A competência deve ser o primeiro dia do mês." });
});

const canReadKpi = (role: string) => hasSupervisorAccess(role) || role === "ASSISTENTE";
const runSelect = `id, status, total_codes, processed_codes, remaining_codes, changed_codes, failed_codes, started_at, finished_at, source, current_code, current_stage, current_code_started_at, current_attempt, last_progress_at, period_start_date::text, period_end_date::text, error_message`;

class EmptyKpiCompanySetError extends Error {
  constructor() {
    super("Nenhuma empresa com código válido foi encontrada para sincronizar.");
    this.name = "EmptyKpiCompanySetError";
  }
}

export const registerKpiSyncRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/kpi/codes/:codigo/history", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canReadKpi(account.role)) {
      return reply.code(403).send({ code: "KPI_READ_FORBIDDEN", message: "Acesso restrito a supervisores e assistentes." });
    }
    const params = z.object({ codigo: z.string().trim().min(1).max(100) }).strict().safeParse(request.params);
    const query = z.object({}).strict().safeParse(request.query);
    if (!params.success || !query.success) {
      return reply.code(400).send({ code: "INVALID_KPI_HISTORY_QUERY", message: "Informe um código válido, sem filtros de período, para consultar o histórico." });
    }
    return reply.send({ data: await readKpiCodeHistory(database, params.data.codigo, new Date()) });
  });

  app.get("/api/kpi/monthly-dashboard", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canReadKpi(account.role)) {
      return reply.code(403).send({ code: "KPI_READ_FORBIDDEN", message: "Acesso restrito a supervisores e assistentes." });
    }
    const query = z.object({ competence: z.iso.date().refine((date) => date.endsWith("-01")) }).strict().safeParse(request.query);
    if (!query.success) return reply.code(400).send({ code: "INVALID_KPI_COMPETENCE", message: "Informe um mês válido para consultar o KPI." });
    return reply.send({ data: await readKpiMonthlyDashboard(database, query.data.competence) });
  });
  app.get("/api/kpi/sync-runs/latest", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canReadKpi(account.role)) {
      return reply.code(403).send({ code: "KPI_READ_FORBIDDEN", message: "Acesso restrito a supervisores e assistentes." });
    }
    const result = await database.query(
      `SELECT ${runSelect} FROM public.kpi_sync_runs ORDER BY started_at DESC, id DESC LIMIT 1`,
    );
    return reply.send({ data: result.rows[0] ?? null });
  });

  app.get("/api/kpi/sync-runs/:runId", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canReadKpi(account.role)) {
      return reply.code(403).send({ code: "KPI_READ_FORBIDDEN", message: "Acesso restrito a supervisores e assistentes." });
    }
    const parsed = runIdSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_KPI_RUN_ID", message: "Identificador de execução KPI inválido." });
    const result = await database.query(
      `SELECT ${runSelect} FROM public.kpi_sync_runs WHERE id = $1::uuid`,
      [parsed.data.runId],
    );
    if (!result.rows[0]) return reply.code(404).send({ code: "KPI_RUN_NOT_FOUND", message: "Execução KPI não encontrada." });
    return reply.send({ data: result.rows[0] });
  });

  app.get("/api/kpi/sync-runs/:runId/movement-rows", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canReadKpi(account.role)) {
      return reply.code(403).send({ code: "KPI_READ_FORBIDDEN", message: "Acesso restrito a supervisores e assistentes." });
    }
    const run = runIdSchema.safeParse(request.params);
    const page = rowsQuerySchema.safeParse(request.query);
    if (!run.success || !page.success) {
      return reply.code(400).send({ code: "INVALID_KPI_MOVEMENT_QUERY", message: "Identificador da execução ou paginação inválidos." });
    }
    const result = await database.query(
      `
        SELECT movements.id,
               movements.sync_run_id,
               movements.codigo,
               movements.empresa,
               movements.competencia::text AS competencia,
               movements.entradas,
               movements.saidas,
               movements.saldo,
               movements.categoria,
               movements.consultado_em,
               movements.created_at
        FROM public.kpi_sync_run_items items
        JOIN public.kpi_movimentos_mensais movements ON movements.codigo = items.codigo
        WHERE items.run_id = $1::uuid
          AND items.status = 'completed'
          AND movements.sync_run_id = items.run_id
        ORDER BY movements.competencia, movements.codigo
        LIMIT $2 OFFSET $3
      `,
      [run.data.runId, page.data.limit, page.data.offset],
    );
    return reply.send({ data: result.rows });
  });

  app.get("/api/kpi/sync-runs/:runId/errors", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canReadKpi(account.role)) {
      return reply.code(403).send({ code: "KPI_READ_FORBIDDEN", message: "Acesso restrito a supervisores e assistentes." });
    }
    const run = runIdSchema.safeParse(request.params);
    const page = rowsQuerySchema.safeParse(request.query);
    if (!run.success || !page.success) {
      return reply.code(400).send({ code: "INVALID_KPI_ERROR_QUERY", message: "Identificador da execução ou paginação inválidos." });
    }
    const result = await database.query(
      `SELECT codigo, stage, error_message, http_status, payload_preview, created_at
       FROM public.kpi_sync_run_errors
       WHERE sync_run_id = $1::uuid
       ORDER BY created_at, id
       LIMIT $2 OFFSET $3`,
      [run.data.runId, page.data.limit, page.data.offset],
    );
    return reply.send({ data: result.rows });
  });

  app.get("/api/kpi/monthly-movements", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canReadKpi(account.role)) {
      return reply.code(403).send({ code: "KPI_READ_FORBIDDEN", message: "Acesso restrito a supervisores e assistentes." });
    }
    const query = monthlyQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ code: "INVALID_KPI_COMPETENCE_QUERY", message: "Competência ou paginação inválidas." });
    }
    const result = await database.query(
      `
        SELECT codigo, empresa, competencia::text AS competencia, entradas, saidas, saldo, categoria,
               period_start_date::text, period_end_date::text, consultado_em
        FROM public.kpi_movimentos_mensais
        WHERE competencia = $1::date
        ORDER BY codigo
        LIMIT $2 OFFSET $3
      `,
      [query.data.competence, query.data.limit, query.data.offset],
    );
    return reply.send({ data: result.rows });
  });

  app.post("/api/kpi/sync-runs", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canReadKpi(account.role)) {
      return reply.code(403).send({ code: "KPI_SYNC_FORBIDDEN", message: "Apenas supervisores e assistentes podem iniciar a sincronização KPI." });
    }
    const parsed = startBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_KPI_SYNC_RANGE",
        message: "O período da sincronização KPI é inválido.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    try {
      const run = await withTransaction(database, async (client) => {
        const created = await client.query<{ id: string }>(
          `INSERT INTO public.kpi_sync_runs (source, status, requested_by_user_id, period_start_date, period_end_date)
           VALUES ('api_daily', 'running', $1::uuid, $2::date, $3::date)
           RETURNING id`,
          [account.id, parsed.data.period_start_date, parsed.data.period_end_date],
        );
        const runId = created.rows[0]?.id;
        if (!runId) throw new Error("KPI run insert returned no ID");
        await client.query(
          `INSERT INTO public.kpi_sync_run_items (run_id, codigo)
           SELECT $1::uuid, normalized.codigo
           FROM (
             SELECT DISTINCT regexp_replace(btrim(empresa.codigo::text), '\\.[0-9]+$', '') AS codigo
             FROM public.empresas empresa
             WHERE empresa.codigo IS NOT NULL AND btrim(empresa.codigo::text) <> ''
           ) normalized
           WHERE normalized.codigo <> ''`,
          [runId],
        );
        const updated = await client.query(
          `UPDATE public.kpi_sync_runs
           SET total_codes = item_counts.total,
               remaining_codes = item_counts.total,
               processed_codes = 0,
               last_progress_at = now(),
               status = CASE WHEN item_counts.total = 0 THEN 'success' ELSE status END,
               finished_at = CASE WHEN item_counts.total = 0 THEN now() ELSE finished_at END
           FROM (SELECT count(*)::integer AS total FROM public.kpi_sync_run_items WHERE run_id = $1::uuid) item_counts
           WHERE id = $1::uuid
           RETURNING ${runSelect}`,
          [runId],
        );
        const result = updated.rows[0];
        if (!result) throw new Error(`KPI run ${runId} disappeared before it was initialized`);
        if (result.total_codes === 0) throw new EmptyKpiCompanySetError();
        return result;
      });
      return reply.code(202).send({ data: run });
    } catch (error) {
      if (error instanceof EmptyKpiCompanySetError) {
        return reply.code(422).send({ code: "KPI_SYNC_NO_COMPANY_CODES", message: error.message });
      }
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
        return reply.code(409).send({ code: "KPI_SYNC_ALREADY_RUNNING", message: "Já existe uma sincronização KPI em andamento." });
      }
      throw error;
    }
  });

  app.post("/api/kpi/sync-runs/:runId/stop", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canReadKpi(account.role)) {
      return reply.code(403).send({ code: "KPI_SYNC_STOP_FORBIDDEN", message: "Apenas supervisores e assistentes podem interromper a sincronização KPI." });
    }
    const parsed = runIdSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_KPI_RUN_ID", message: "Identificador de execução KPI inválido." });
    const stopped = await withTransaction(database, async (client) => {
      const locked = await client.query<{ status: string }>(
        "SELECT status FROM public.kpi_sync_runs WHERE id = $1::uuid FOR UPDATE",
        [parsed.data.runId],
      );
      const current = locked.rows[0];
      if (!current) return { kind: "missing" as const };
      if (current.status !== "running") return { kind: "terminal" as const, status: current.status };
      await client.query(
        `UPDATE public.kpi_sync_run_items
         SET status = 'stopped', finished_at = now(), worker_id = NULL,
             last_error = 'Sincronização interrompida manualmente.', updated_at = now()
         WHERE run_id = $1::uuid AND status IN ('pending', 'processing', 'retrying')`,
        [parsed.data.runId],
      );
      const result = await client.query(
        `UPDATE public.kpi_sync_runs
         SET status = 'failed', finished_at = now(), error_message = 'Sincronização interrompida manualmente.',
             processed_codes = (SELECT count(*)::integer FROM public.kpi_sync_run_items WHERE run_id = $1::uuid AND status IN ('completed', 'failed', 'stopped')),
             failed_codes = (SELECT count(*)::integer FROM public.kpi_sync_run_items WHERE run_id = $1::uuid AND status = 'failed'),
             changed_codes = (SELECT count(*)::integer FROM public.kpi_sync_run_items WHERE run_id = $1::uuid AND changed),
             remaining_codes = 0, current_code = NULL, current_stage = NULL,
             current_code_started_at = NULL, current_attempt = NULL, last_progress_at = now()
         WHERE id = $1::uuid
         RETURNING ${runSelect}`,
        [parsed.data.runId],
      );
      return { kind: "stopped" as const, data: result.rows[0] };
    });
    if (stopped.kind === "missing") return reply.code(404).send({ code: "KPI_RUN_NOT_FOUND", message: "Execução KPI não encontrada." });
    if (stopped.kind === "terminal") return reply.code(409).send({ code: "KPI_RUN_NOT_RUNNING", message: `A execução KPI já terminou com status ${stopped.status}.` });
    return reply.send({ data: stopped.data });
  });
};
