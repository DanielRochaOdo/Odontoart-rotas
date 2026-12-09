import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { persistEmpresa, queueCandidateFor } from "../empresaPersistence.js";
import type { QueueRegistration } from "../empresaPersistence.js";
import { fetchOdontoartCompany, OdontoartErpError } from "../odontoartErpClient.js";
import { withTransaction } from "../transaction.js";
import { empresaCreateSchema } from "../schemas/empresaCreate.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const importSchema = z.object({
  data: z.array(empresaCreateSchema).min(1).max(80),
}).strict();
const ERP_LOOKUP_CONCURRENCY = 6;

export const registerEmpresaImportRoutes = (app: FastifyInstance, database: Pool, erpToken: string) => {
  app.post("/api/empresas/import", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role)) {
      return reply.code(403).send({ code: "EMPRESA_IMPORT_FORBIDDEN", message: "Apenas supervisores podem importar empresas." });
    }

    const parsed = importSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_EMPRESA_IMPORT",
        message: "O lote de empresas é inválido.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const rows = parsed.data.data;
    const codes = [...new Set(rows.map((row) => row.codigo?.trim()).filter((code): code is string => Boolean(code)))];
    const erpByCode = new Map<string, unknown>();
    let cursor = 0;
    try {
      const workers = Array.from({ length: Math.min(ERP_LOOKUP_CONCURRENCY, codes.length) }, async () => {
        while (true) {
          const index = cursor++;
          if (index >= codes.length) return;
          const code = codes[index];
          if (!code) continue;
          erpByCode.set(code, await fetchOdontoartCompany(erpToken, code));
        }
      });
      await Promise.all(workers);
    } catch (error) {
      request.log.error({ err: error, batch_size: rows.length }, "ERP lookup failed before company import transaction");
      if (!(error instanceof OdontoartErpError)) throw error;
      return reply.code(error.status).send({
        code: error.code,
        message: error.message,
        details: error.upstreamStatus ? { upstream_status: error.upstreamStatus } : undefined,
      });
    }

    const created = await withTransaction(database, async (client) => {
      const inserted: Array<{ data: Record<string, unknown>; queueRegistration: QueueRegistration }> = [];
      for (const row of rows) {
        const code = row.codigo?.trim() || null;
        const result = await persistEmpresa(
          client,
          account,
          row,
          queueCandidateFor(code, code ? erpByCode.get(code) : null),
        );
        if (result.kind === "created") {
          inserted.push({ data: result.data, queueRegistration: result.queueRegistration });
        }
      }
      return inserted;
    });

    return reply.send({
      data: created.map((row) => row.data),
      queue_registration: created.map((row) => ({
        empresa_id: row.data.id,
        ...row.queueRegistration,
      })),
      ignored_duplicates: rows.length - created.length,
    });
  });
};
