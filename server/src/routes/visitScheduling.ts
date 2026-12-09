import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";
import { withTransaction } from "../transaction.js";
import { writeAudit } from "../audit.js";
import { ensureRouteStop, getOrCreateRoute, lockRoutes, removeRouteStopIfUnused } from "../routeOperations.js";

const paramsSchema = z.object({ visitId: z.string().uuid() }).strict();
const bodySchema = z.object({
  assigned_to_user_id: z.string().uuid(),
  visit_date: z.iso.date(),
}).strict();

type VisitSnapshot = {
  data: Record<string, unknown>;
};

const isVisitUniqueConflict = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && "constraint" in error &&
  (error as { code?: string; constraint?: string }).code === "23505" &&
  (error as { constraint?: string }).constraint === "visits_empresa_assignee_date_unique_idx";

export const registerVisitSchedulingRoutes = (app: FastifyInstance, database: Pool) => {
  app.patch("/api/visits/:visitId/schedule", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "VISIT_SCHEDULE_FORBIDDEN", message: "Apenas supervisores e assistentes podem remanejar visitas." });
    }

    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "INVALID_VISIT_ID", message: "Identificador da visita inválido." });
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_VISIT_SCHEDULE",
        message: "Informe um responsável e uma data válidos para remanejar a visita.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    try {
      const result = await withTransaction(database, async (client) => {
        const selected = await client.query<VisitSnapshot>(
          "SELECT to_jsonb(v) AS data FROM public.visits v WHERE v.id = $1::uuid FOR UPDATE",
          [params.data.visitId],
        );
        const previous = selected.rows[0]?.data;
        if (!previous) return { kind: "not-found" as const };
        if (previous.completed_at !== null) return { kind: "already-completed" as const };
        const empresaId = typeof previous.empresa_id === "string" ? previous.empresa_id : null;
        if (!empresaId) return { kind: "company-missing" as const };

        const isSupervisorVisit = previous.visit_type === "SUPERVISOR_RELACIONAMENTO";
        const assignee = await client.query<{ role: string; display_name: string | null }>(
          `SELECT role, display_name
           FROM public.profiles
           WHERE user_id = $1::uuid AND is_inactive = false`,
          [parsed.data.assigned_to_user_id],
        );
        const profile = assignee.rows[0];
        if (!profile) return { kind: "assignee-not-found" as const };
        const allowedRole = isSupervisorVisit
          ? profile.role === "VENDEDOR" || hasSupervisorAccess(profile.role)
          : profile.role === "VENDEDOR";
        if (!allowedRole) return { kind: "assignee-role-invalid" as const };
        const assigneeName = profile.display_name ?? parsed.data.assigned_to_user_id;

        const duplicateVisit = await client.query(
          `SELECT id FROM public.visits
           WHERE empresa_id = $1::uuid
             AND assigned_to_user_id = $2::uuid
             AND visit_date = $3::date
             AND id <> $4::uuid
           FOR UPDATE`,
          [empresaId, parsed.data.assigned_to_user_id, parsed.data.visit_date, params.data.visitId],
        );
        if (duplicateVisit.rows.length > 0) return { kind: "duplicate-visit" as const };

        const route = await getOrCreateRoute(client, account, {
          assignedToUserId: parsed.data.assigned_to_user_id,
          visitDate: parsed.data.visit_date,
          assigneeName,
          createdBy: account.id,
        });
        if (route.kind === "ambiguous") return { kind: "ambiguous-route" as const };
        const routeId = route.id;

        const routeIdsToLock = Array.from(new Set([routeId, previous.route_id].filter(
          (id): id is string => typeof id === "string",
        )));
        if (!await lockRoutes(client, routeIdsToLock)) {
          throw new Error(`A route disappeared while scheduling visit ${params.data.visitId}`);
        }

        const destinationStop = await ensureRouteStop(client, account, routeId, empresaId);
        if (destinationStop.kind === "ambiguous") return { kind: "ambiguous-stop" as const };

        const scheduleChanged = previous.assigned_to_user_id !== parsed.data.assigned_to_user_id ||
          previous.assigned_to_name !== assigneeName ||
          String(previous.visit_date) !== parsed.data.visit_date ||
          previous.route_id !== routeId;
        let nextVisit = previous;
        if (scheduleChanged) {
          const updated = await client.query<{ data: Record<string, unknown> }>(
            `UPDATE public.visits AS v
             SET assigned_to_user_id = $2::uuid,
                 assigned_to_name = $3,
                 visit_date = $4::date,
                 route_id = $5::uuid,
                 updated_at = now()
             WHERE v.id = $1::uuid
             RETURNING to_jsonb(v) AS data`,
            [params.data.visitId, parsed.data.assigned_to_user_id, assigneeName, parsed.data.visit_date, routeId],
          );
          const updatedVisit = updated.rows[0]?.data;
          if (!updatedVisit) throw new Error(`Locked visit disappeared before schedule update: ${params.data.visitId}`);
          nextVisit = updatedVisit;
          await writeAudit(client, account, "visits", "UPDATE", params.data.visitId, previous, nextVisit);
        }

        const previousRouteId = typeof previous.route_id === "string" ? previous.route_id : null;
        if (previousRouteId && previousRouteId !== routeId) {
          await removeRouteStopIfUnused(client, account, previousRouteId, empresaId);
        }

        if (isSupervisorVisit) {
          const supervisorIds = await client.query<{ supervisor_user_id: string }>(
            `SELECT DISTINCT candidates.user_id AS supervisor_user_id
             FROM (
               SELECT vs.supervisor_user_id AS user_id
               FROM public.visit_supervisors vs
               WHERE vs.visit_id = $1::uuid
               UNION
               SELECT p.user_id
               FROM public.profiles p
               WHERE p.role IN ('SUPERVISOR', 'ADMIN')
                 AND p.user_id = ANY($2::uuid[])
             ) candidates`,
            [
              params.data.visitId,
              [previous.assigned_to_user_id, parsed.data.assigned_to_user_id, hasSupervisorAccess(account.role) ? account.id : null]
                .filter((id): id is string => typeof id === "string"),
            ],
          );
          if (supervisorIds.rows.length > 0) {
            const insertedLinks = await client.query<{ supervisor_user_id: string; data: Record<string, unknown> }>(
              `INSERT INTO public.visit_supervisors AS link (visit_id, supervisor_user_id, created_by)
               SELECT $1::uuid, requested.supervisor_user_id, $3::uuid
               FROM unnest($2::uuid[]) AS requested(supervisor_user_id)
               ON CONFLICT (visit_id, supervisor_user_id) DO NOTHING
               RETURNING link.supervisor_user_id, to_jsonb(link) AS data`,
              [params.data.visitId, supervisorIds.rows.map((row) => row.supervisor_user_id), account.id],
            );
            for (const link of insertedLinks.rows) {
              await writeAudit(
                client,
                account,
                "visit_supervisors",
                "INSERT",
                `${params.data.visitId}:${link.supervisor_user_id}`,
                null,
                link.data,
              );
            }
          }
        }

        return { kind: "scheduled" as const, visit: nextVisit, route_id: routeId };
      });

      if (result.kind === "not-found") return reply.code(404).send({ code: "VISIT_NOT_FOUND", message: "Visita não encontrada." });
      if (result.kind === "already-completed") return reply.code(409).send({ code: "VISIT_ALREADY_COMPLETED", message: "Visitas registradas não podem ser remanejadas." });
      if (result.kind === "company-missing") return reply.code(409).send({ code: "VISIT_COMPANY_MISSING", message: "A visita não está vinculada a uma empresa canônica." });
      if (result.kind === "assignee-not-found") return reply.code(404).send({ code: "VISIT_ASSIGNEE_NOT_FOUND", message: "O responsável selecionado não possui perfil ativo." });
      if (result.kind === "assignee-role-invalid") return reply.code(422).send({ code: "VISIT_ASSIGNEE_ROLE_INVALID", message: "O perfil selecionado não pode receber este tipo de visita." });
      if (result.kind === "duplicate-visit") return reply.code(409).send({ code: "VISIT_ALREADY_ASSIGNED_ON_DATE", message: "Já existe outra visita para esta empresa, responsável e data. Resolva a duplicidade antes do remanejamento." });
      if (result.kind === "ambiguous-route") return reply.code(409).send({ code: "ROUTE_ASSIGNMENT_AMBIGUOUS", message: "Há mais de uma rota para este responsável e data. Corrija as rotas duplicadas antes do remanejamento." });
      if (result.kind === "ambiguous-stop") return reply.code(409).send({ code: "ROUTE_STOP_AMBIGUOUS", message: "Há mais de uma parada desta empresa na rota de destino. Corrija a duplicidade antes do remanejamento." });
      return reply.send({ data: { visit: result.visit, route_id: result.route_id } });
    } catch (error) {
      if (isVisitUniqueConflict(error)) {
        return reply.code(409).send({ code: "VISIT_ALREADY_ASSIGNED_ON_DATE", message: "Outra operação agendou esta empresa para o mesmo responsável e data." });
      }
      throw error;
    }
  });
};
