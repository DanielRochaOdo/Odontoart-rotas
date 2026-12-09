import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser } from "./auth.js";

const querySchema = z.object({ codigo: z.string().trim().min(1).max(100) }).strict();

type KpiImportDetailRow = {
  codigo: string;
  vidas_in: string;
  vidas_out: string;
  categoria: string;
  month_key: string;
  source_filename: string;
  import_created_at: string;
};

export const registerAgendaKpiImportRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/agenda/kpi-import-values", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({
        code: "KPI_IMPORT_READ_FORBIDDEN",
        message: "Apenas supervisores e assistentes podem consultar o histórico de importação do KPI.",
      });
    }

    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_KPI_IMPORT_QUERY",
        message: "Informe um código de empresa válido para consultar o histórico de importação do KPI.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const result = await database.query<KpiImportDetailRow>(
      `
        SELECT rows.codigo,
               rows.vidas_in::text AS vidas_in,
               rows.vidas_out::text AS vidas_out,
               rows.categoria,
               rows.month_key,
               imports.source_filename,
               imports.created_at::text AS import_created_at
        FROM public.kpi_import_rows rows
        JOIN public.kpi_imports imports ON imports.id = rows.import_id
        WHERE rows.codigo = $1
        ORDER BY rows.created_at DESC, rows.id DESC
        LIMIT 1
      `,
      [parsed.data.codigo],
    );
    const row = result.rows[0];
    if (!row) {
      return reply.code(404).send({
        code: "KPI_IMPORT_NOT_FOUND",
        message: "Código não encontrado no histórico de importação do KPI.",
      });
    }

    const vidasIn = Number(row.vidas_in);
    const vidasOut = Number(row.vidas_out);
    if (!Number.isFinite(vidasIn) || !Number.isFinite(vidasOut)) {
      throw new Error(`KPI import row for company code ${row.codigo} contains a non-finite value`);
    }

    return reply.send({
      data: {
        codigo: row.codigo,
        vidas_in: vidasIn,
        vidas_out: vidasOut,
        categoria: row.categoria,
        month_key: row.month_key,
        source_filename: row.source_filename,
        import_created_at: row.import_created_at,
      },
    });
  });
};
