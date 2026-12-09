import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { withTransaction } from "../transaction.js";
import { ensureRouteStop, getOrCreateRoute, lockRoutes } from "../routeOperations.js";
import { writeAudit } from "../audit.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const paramsSchema = z.object({ visitId: z.string().uuid() }).strict();
const bodySchema = z.object({
  assigned_to_user_ids: z.array(z.string().uuid()).min(1).max(100),
  supervisor_user_ids: z.array(z.string().uuid()).max(100),
}).strict();

type VisitSnapshot = {
  id: string;
  empresa_id: string | null;
  visit_date: string;
  perfil_visita: string | null;
  perfil_visita_opcoes: string | null;
  visit_type: "VENDEDOR" | "SUPERVISOR_RELACIONAMENTO";
  supervisor_reason: string | null;
};

type AssignmentResult =
  | { kind: "visit-not-found" }
  | { kind: "company-missing" }
  | { kind: "assignee-not-found" }
  | { kind: "assignee-role-invalid" }
  | { kind: "supervisor-not-found" }
  | { kind: "visit-already-assigned" }
  | { kind: "route-ambiguous" }
  | { kind: "route-stop-ambiguous" }
  | { kind: "assigned"; visits: Record<string, unknown>[] };

const hasUniqueValues = (values: readonly string[]) => new Set(values).size === values.length;
const isVisitUniqueConflict = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && "constraint" in error &&
  (error as { code?: string; constraint?: string }).code === "23505" &&
  (error as { constraint?: string }).constraint === "visits_empresa_assignee_date_unique_idx";

export const registerVisitAssignmentRoutes = (app: FastifyInstance, database: Pool) => {
  app.post("/api/visits/:visitId/assignments", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "VISIT_ASSIGNMENT_FORBIDDEN", message: "Apenas supervisores e assistentes podem adicionar responsáveis." });
    }

    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "INVALID_VISIT_ID", message: "Identificador da visita inválido." });
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_VISIT_ASSIGNMENT",
        message: "Informe ao menos um responsável válido.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }
    if (!hasUniqueValues(parsed.data.assigned_to_user_ids) || !hasUniqueValues(parsed.data.supervisor_user_ids)) {
      return reply.code(400).send({ code: "DUPLICATE_ASSIGNMENT_IDS", message: "A solicitação contém identificadores repetidos." });
    }

    let result: AssignmentResult;
    try {
      result = await withTransaction<AssignmentResult>(database, async (client) => {
      const selected = await client.query<VisitSnapshot>(
        `SELECT id, empresa_id, visit_date::text, perfil_visita, perfil_visita_opcoes, visit_type, supervisor_reason
         FROM public.visits WHERE id = $1::uuid FOR UPDATE`,
        [params.data.visitId],
      );
      const seed = selected.rows[0];
      if (!seed) return { kind: "visit-not-found" as const };
      if (!seed.empresa_id) return { kind: "company-missing" as const };

      const selectedProfiles = await client.query<{
        user_id: string;
        role: string;
        display_name: string | null;
        is_inactive: boolean;
      }>(
        `SELECT user_id, role, display_name, is_inactive
         FROM public.profiles
         WHERE user_id = ANY($1::uuid[])`,
        [parsed.data.assigned_to_user_ids],
      );
      const profiles = new Map(selectedProfiles.rows.map((profile) => [profile.user_id, profile]));
      if (profiles.size !== parsed.data.assigned_to_user_ids.length || selectedProfiles.rows.some((profile) => profile.is_inactive)) {
        return { kind: "assignee-not-found" as const };
      }

      const allowedRoles = seed.visit_type === "SUPERVISOR_RELACIONAMENTO"
        ? new Set(["VENDEDOR", "SUPERVISOR", "ADMIN"])
        : new Set(["VENDEDOR"]);
      if (selectedProfiles.rows.some((profile) => !allowedRoles.has(profile.role))) {
        return { kind: "assignee-role-invalid" as const };
      }

      const existingSupervisorLinks = await client.query<{ supervisor_user_id: string }>(
        "SELECT supervisor_user_id FROM public.visit_supervisors WHERE visit_id = $1::uuid ORDER BY supervisor_user_id",
        [seed.id],
      );
      const supervisorIds = Array.from(new Set([
        ...existingSupervisorLinks.rows.map(({ supervisor_user_id }) => supervisor_user_id),
        ...parsed.data.supervisor_user_ids,
        ...(hasSupervisorAccess(account.role) ? [account.id] : []),
        ...selectedProfiles.rows.filter((profile) => hasSupervisorAccess(profile.role)).map(({ user_id }) => user_id),
      ])).sort();

      if (seed.visit_type === "SUPERVISOR_RELACIONAMENTO" && supervisorIds.length > 0) {
        const activeSupervisors = await client.query<{ user_id: string }>(
          `SELECT user_id FROM public.profiles
           WHERE user_id = ANY($1::uuid[]) AND role IN ('SUPERVISOR', 'ADMIN') AND is_inactive = false`,
          [supervisorIds],
        );
        if (activeSupervisors.rows.length !== supervisorIds.length) return { kind: "supervisor-not-found" as const };
      }

      const assignmentIds = [...parsed.data.assigned_to_user_ids].sort();
      for (const assignedToUserId of assignmentIds) {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::date::text, 0))",
          [assignedToUserId, seed.visit_date],
        );
      }

      const insertedVisits: Record<string, unknown>[] = [];
      for (const assignedToUserId of assignmentIds) {
        const profile = profiles.get(assignedToUserId);
        if (!profile) throw new Error(`Validated assignee profile disappeared from request map: ${assignedToUserId}`);

        const duplicate = await client.query<{ id: string }>(
          `SELECT id FROM public.visits
           WHERE empresa_id = $1::uuid AND assigned_to_user_id = $2::uuid AND visit_date = $3::date
           LIMIT 1 FOR UPDATE`,
          [seed.empresa_id, assignedToUserId, seed.visit_date],
        );
        if (duplicate.rows.length > 0) return { kind: "visit-already-assigned" as const };

        const route = await getOrCreateRoute(client, account, {
          assignedToUserId,
          visitDate: seed.visit_date,
          assigneeName: profile.display_name ?? assignedToUserId,
          createdBy: account.id,
        });
        if (route.kind === "ambiguous") return { kind: "route-ambiguous" as const };
        if (!await lockRoutes(client, [route.id])) {
          throw new Error(`Route disappeared while assigning visit for assignee ${assignedToUserId} on ${seed.visit_date}`);
        }

        const inserted = await client.query<{ id: string; data: Record<string, unknown> }>(
          `INSERT INTO public.visits AS v
             (empresa_id, assigned_to_user_id, assigned_to_name, visit_date, perfil_visita,
              perfil_visita_opcoes, route_id, created_by, visit_type, supervisor_reason)
           VALUES ($1::uuid, $2::uuid, $3, $4::date, $5, $6, $7::uuid, $8::uuid, $9, $10)
           RETURNING id, to_jsonb(v) AS data`,
          [seed.empresa_id, assignedToUserId, profile.display_name ?? assignedToUserId, seed.visit_date,
            seed.perfil_visita, seed.perfil_visita_opcoes, route.id, account.id, seed.visit_type, seed.supervisor_reason],
        );
        const visit = inserted.rows[0];
        if (!visit) throw new Error(`Visit insertion returned no row for assignee ${assignedToUserId} on ${seed.visit_date}`);
        await writeAudit(client, account, "visits", "INSERT", visit.id, null, visit.data);

        const stop = await ensureRouteStop(client, account, route.id, seed.empresa_id);
        if (stop.kind === "ambiguous") return { kind: "route-stop-ambiguous" as const };

        if (seed.visit_type === "SUPERVISOR_RELACIONAMENTO" && supervisorIds.length > 0) {
          const links = await client.query<{ supervisor_user_id: string; data: Record<string, unknown> }>(
            `INSERT INTO public.visit_supervisors AS link (visit_id, supervisor_user_id, created_by)
             SELECT $1::uuid, requested.supervisor_user_id, $3::uuid
             FROM unnest($2::uuid[]) AS requested(supervisor_user_id)
             ON CONFLICT (visit_id, supervisor_user_id) DO NOTHING
             RETURNING link.supervisor_user_id, to_jsonb(link) AS data`,
            [visit.id, supervisorIds, account.id],
          );
          for (const link of links.rows) {
            await writeAudit(client, account, "visit_supervisors", "INSERT", `${visit.id}:${link.supervisor_user_id}`, null, link.data);
          }
        }

        insertedVisits.push(visit.data);
      }

      return { kind: "assigned" as const, visits: insertedVisits };
      });
    } catch (error) {
      if (isVisitUniqueConflict(error)) {
        return reply.code(409).send({ code: "VISIT_ALREADY_ASSIGNED_ON_DATE", message: "Outra operação atribuiu esta empresa ao mesmo responsável e data." });
      }
      throw error;
    }

    if (result.kind === "visit-not-found") return reply.code(404).send({ code: "VISIT_NOT_FOUND", message: "Visita de referência não encontrada." });
    if (result.kind === "company-missing") return reply.code(409).send({ code: "VISIT_COMPANY_MISSING", message: "A visita de referência não está vinculada a uma empresa canônica." });
    if (result.kind === "assignee-not-found") return reply.code(422).send({ code: "VISIT_ASSIGNEE_NOT_FOUND", message: "Um ou mais responsáveis não possuem perfil ativo." });
    if (result.kind === "assignee-role-invalid") return reply.code(422).send({ code: "VISIT_ASSIGNEE_ROLE_INVALID", message: "Um ou mais perfis não podem receber este tipo de visita." });
    if (result.kind === "supervisor-not-found") return reply.code(422).send({ code: "VISIT_SUPERVISOR_NOT_FOUND", message: "Um ou mais supervisores vinculados estão ausentes ou inativos." });
    if (result.kind === "visit-already-assigned") return reply.code(409).send({ code: "VISIT_ALREADY_ASSIGNED_ON_DATE", message: "Já existe visita para esta empresa, responsável e data." });
    if (result.kind === "route-ambiguous") return reply.code(409).send({ code: "ROUTE_ASSIGNMENT_AMBIGUOUS", message: "Há mais de uma rota para um responsável nesta data. Corrija as rotas duplicadas antes de atribuir visitas." });
    if (result.kind === "route-stop-ambiguous") return reply.code(409).send({ code: "ROUTE_STOP_AMBIGUOUS", message: "Há mais de uma parada desta empresa em uma rota. Corrija as duplicidades antes de atribuir visitas." });
    return reply.code(201).send({ data: { visits: result.visits } });
  });
};
