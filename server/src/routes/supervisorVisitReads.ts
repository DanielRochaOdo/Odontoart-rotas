import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser } from "./auth.js";

const bodySchema = z.object({
  empresa_ids: z.array(z.uuid()).min(1).max(500),
  supervisor_user_id: z.uuid().nullable().optional(),
}).strict().superRefine(({ empresa_ids }, context) => {
  if (new Set(empresa_ids).size !== empresa_ids.length) {
    context.addIssue({ code: "custom", path: ["empresa_ids"], message: "Company IDs must be unique." });
  }
});

type LatestSupervisorVisit = {
  empresa_id: string;
  visit_date: string;
  completed_vidas: number | null;
  assigned_to_user_id: string | null;
  assigned_to_name: string | null;
  supervisor_reason: string | null;
};

export const registerSupervisorVisitReadRoutes = (app: FastifyInstance, database: Pool) => {
  app.post("/api/agenda/supervisor-visit-data", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({
        code: "SUPERVISOR_VISIT_READ_FORBIDDEN",
        message: "Apenas supervisores e assistentes podem consultar o histórico de visitas de supervisão.",
      });
    }

    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_SUPERVISOR_VISIT_READ_REQUEST",
        message: "A lista de empresas ou o supervisor solicitado é inválido.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const supervisorUserId = parsed.data.supervisor_user_id ?? null;
    if (hasSupervisorAccess(account.role) && supervisorUserId && supervisorUserId !== account.id) {
      return reply.code(403).send({
        code: "SUPERVISOR_VISIT_READ_SCOPE_FORBIDDEN",
        message: "Um supervisor só pode consultar as visitas vinculadas ao próprio usuário.",
      });
    }

    const result = await database.query<LatestSupervisorVisit>(
      `
        WITH ranked AS MATERIALIZED (
          SELECT v.empresa_id,
                 v.visit_date::text AS visit_date,
                 v.completed_vidas,
                 v.assigned_to_user_id,
                 v.assigned_to_name,
                 v.supervisor_reason,
                 row_number() OVER (
                   PARTITION BY v.empresa_id
                   ORDER BY v.visit_date DESC, v.completed_at DESC, v.id DESC
                 ) AS visit_rank
          FROM public.visits v
          WHERE v.empresa_id = ANY($1::uuid[])
            AND v.visit_type = 'SUPERVISOR_RELACIONAMENTO'
            AND v.completed_at IS NOT NULL
            AND v.no_visit_reason IS NULL
            AND v.deleted_at IS NULL
            AND (
              $2::uuid IS NULL
              OR v.assigned_to_user_id = $2::uuid
              OR EXISTS (
                SELECT 1
                FROM public.visit_supervisors vs
                WHERE vs.visit_id = v.id
                  AND vs.supervisor_user_id = $2::uuid
              )
            )
        )
        SELECT empresa_id, visit_date, completed_vidas, assigned_to_user_id,
               assigned_to_name, supervisor_reason
        FROM ranked
        WHERE visit_rank = 1
          AND visit_date IS NOT NULL
        ORDER BY empresa_id
      `,
      [parsed.data.empresa_ids, supervisorUserId],
    );

    return reply.send({ data: result.rows });
  });
};
