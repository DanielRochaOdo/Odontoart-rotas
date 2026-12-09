import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser } from "./auth.js";

const querySchema = z.object({
  empresaIds: z.string().transform((value) => value.split(",").map((id) => id.trim())).pipe(
    z.array(z.uuid()).min(1).max(100),
  ),
  view: z.enum(["records", "upcoming"]).default("records"),
}).strict().superRefine(({ empresaIds }, context) => {
  if (new Set(empresaIds).size !== empresaIds.length) {
    context.addIssue({ code: "custom", path: ["empresaIds"], message: "Company IDs must be unique." });
  }
});

const canManageAgenda = (role: string) => hasSupervisorAccess(role) || role === "ASSISTENTE";

export const registerAgendaVisitReadRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/agenda/visit-data", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManageAgenda(account.role)) {
      return reply.code(403).send({ code: "AGENDA_VISIT_READ_FORBIDDEN", message: "Apenas supervisores e assistentes podem consultar o histórico da Agenda." });
    }
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({
      code: "INVALID_AGENDA_VISIT_QUERY",
      message: "A lista de empresas para consultar visitas é inválida.",
      issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
    });

    if (parsed.data.view === "upcoming") {
      const result = await database.query<{ empresa_id: string }>(
        `SELECT DISTINCT empresa_id
         FROM public.visits
         WHERE empresa_id = ANY($1::uuid[])
           AND route_id IS NOT NULL
           AND completed_at IS NULL
           AND visit_date >= (now() AT TIME ZONE 'America/Fortaleza')::date
         ORDER BY empresa_id`,
        [parsed.data.empresaIds],
      );
      return reply.send({ data: result.rows.map(({ empresa_id }) => empresa_id) });
    }

    const result = await database.query<{
      scheduled: AgendaScheduledVisit[];
      history: AgendaVisitHistory[];
    }>(
      `WITH matching AS MATERIALIZED (
         SELECT id, empresa_id, visit_date::text AS visit_date, assigned_to_user_id, assigned_to_name,
                perfil_visita, instructions, completed_at, completed_vidas, no_visit_reason,
                no_visit_observation, route_id, visit_type, supervisor_reason
         FROM public.visits
         WHERE empresa_id = ANY($1::uuid[])
       )
       SELECT COALESCE(
                (SELECT jsonb_agg(jsonb_build_object(
                   'id', id, 'cliente_id', empresa_id, 'visit_date', visit_date,
                   'assigned_to_user_id', assigned_to_user_id, 'assigned_to_name', assigned_to_name,
                   'perfil_visita', perfil_visita, 'instructions', instructions, 'completed_at', completed_at,
                   'route_id', route_id, 'visit_type', visit_type, 'supervisor_reason', supervisor_reason
                 ) ORDER BY visit_date ASC, id ASC)
                 FROM matching WHERE completed_at IS NULL),
                '[]'::jsonb
              ) AS scheduled,
              COALESCE(
                (SELECT jsonb_agg(jsonb_build_object(
                   'cliente_id', empresa_id, 'visit_date', visit_date,
                   'assigned_to_user_id', assigned_to_user_id, 'assigned_to_name', assigned_to_name,
                   'completed_at', completed_at, 'completed_vidas', completed_vidas,
                   'no_visit_reason', no_visit_reason, 'no_visit_observation', no_visit_observation,
                   'route_id', route_id, 'visit_type', visit_type, 'supervisor_reason', supervisor_reason
                 ) ORDER BY completed_at DESC NULLS LAST, visit_date DESC, id DESC)
                 FROM matching),
                '[]'::jsonb
              ) AS history`,
      [parsed.data.empresaIds],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Agenda visit data query returned no aggregate row");
    return reply.send({ scheduled: row.scheduled, history: row.history });
  });
};

type AgendaScheduledVisit = {
  id: string;
  cliente_id: string | null;
  visit_date: string;
  assigned_to_user_id: string | null;
  assigned_to_name: string | null;
  perfil_visita: string | null;
  instructions: string | null;
  completed_at: string | null;
  route_id: string | null;
  visit_type: string | null;
  supervisor_reason: string | null;
};

type AgendaVisitHistory = {
  cliente_id: string | null;
  visit_date: string;
  assigned_to_user_id: string | null;
  assigned_to_name: string | null;
  completed_at: string | null;
  completed_vidas: number | null;
  no_visit_reason: string | null;
  no_visit_observation: string | null;
  route_id: string | null;
  visit_type: string | null;
  supervisor_reason: string | null;
};
