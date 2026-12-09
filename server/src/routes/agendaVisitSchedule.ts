import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit, type AuditTableName } from "../audit.js";
import { ensureRouteStop, getOrCreateRoute, lockRoutes, removeRouteStopIfUnused } from "../routeOperations.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const paramsSchema = z.object({ empresaId: z.uuid() }).strict();
const bodySchema = z.object({
  visits: z.array(z.object({
    id: z.uuid().optional(),
    assigned_to_user_id: z.uuid(),
    visit_date: z.iso.date(),
    perfil_visita: z.string().trim().nullable(),
    perfil_visita_opcoes: z.string().nullable(),
  }).strict()).max(250),
}).strict().superRefine(({ visits }, context) => {
  const ids = visits.flatMap(({ id }) => id ? [id] : []);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["visits"], message: "Visit IDs must be unique." });
  }
  const assignments = visits.map(({ assigned_to_user_id, visit_date }) => `${assigned_to_user_id}:${visit_date}`);
  if (new Set(assignments).size !== assignments.length) {
    context.addIssue({ code: "custom", path: ["visits"], message: "A company cannot be scheduled twice for the same assignee and date." });
  }
});

type VisitSnapshot = {
  id: string;
  empresa_id: string;
  assigned_to_user_id: string | null;
  assigned_to_name: string | null;
  visit_date: string;
  perfil_visita: string | null;
  perfil_visita_opcoes: string | null;
  route_id: string | null;
  visit_type: "VENDEDOR" | "SUPERVISOR_RELACIONAMENTO";
  completed_at: Date | string | null;
  data: Record<string, unknown>;
};

type AuditEntry = {
  tableName: AuditTableName;
  recordId: string;
  action: "INSERT" | "UPDATE" | "DELETE";
  oldData: unknown | null;
  newData: unknown | null;
};

class ScheduleConflict extends Error {
  constructor(readonly kind: "ambiguous-route" | "ambiguous-stop" | "completed-conflict", readonly details?: unknown) {
    super(kind);
    this.name = "ScheduleConflict";
  }
}

const writeAuditEntries = async (
  client: Parameters<typeof writeAudit>[0],
  account: Parameters<typeof writeAudit>[1],
  entries: AuditEntry[],
) => {
  for (const entry of entries) {
    await writeAudit(client, account, entry.tableName, entry.action, entry.recordId, entry.oldData, entry.newData);
  }
};

export const registerAgendaVisitScheduleRoutes = (app: FastifyInstance, database: Pool) => {
  app.put("/api/agenda/empresas/:empresaId/visits", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "AGENDA_SCHEDULE_FORBIDDEN", message: "Apenas supervisores e assistentes podem editar o agendamento da Agenda." });
    }

    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "INVALID_EMPRESA_ID", message: "Identificador da empresa inválido." });
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({
      code: "INVALID_AGENDA_SCHEDULE",
      message: "Os agendamentos informados são inválidos.",
      issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
    });

    try {
      const result = await withTransaction(database, async (client) => {
        const companyResult = await client.query<{ data: Record<string, unknown> }>(
          `SELECT to_jsonb(e) AS data FROM public.empresas e
           WHERE e.id = $1::uuid AND e.deleted_at IS NULL FOR UPDATE`,
          [params.data.empresaId],
        );
        const companyBefore = companyResult.rows[0]?.data;
        if (!companyBefore) return { kind: "empresa-not-found" as const };

        const existingResult = await client.query<VisitSnapshot>(
          `SELECT v.id, v.empresa_id, v.assigned_to_user_id, v.assigned_to_name,
                  v.visit_date::text, v.perfil_visita, v.perfil_visita_opcoes,
                  v.route_id, v.visit_type, v.completed_at, to_jsonb(v) AS data
           FROM public.visits v
           WHERE v.empresa_id = $1::uuid AND v.completed_at IS NULL
           ORDER BY v.id FOR UPDATE`,
          [params.data.empresaId],
        );
        const existingById = new Map(existingResult.rows.map((visit) => [visit.id, visit]));
        const unknownIds = parsed.data.visits.flatMap(({ id }) => id && !existingById.has(id) ? [id] : []);
        if (unknownIds.length > 0) return { kind: "visit-not-found" as const, visitIds: unknownIds };

        const assigneeIds = [...new Set(parsed.data.visits.map(({ assigned_to_user_id }) => assigned_to_user_id))];
        const profilesResult = await client.query<{
          user_id: string;
          role: "VENDEDOR" | "SUPERVISOR" | "ASSISTENTE" | "ADMIN";
          display_name: string | null;
          is_inactive: boolean;
          deleted_at: Date | null;
          supervisor_name: string | null;
        }>(
          `SELECT p.user_id, p.role, p.display_name, p.is_inactive, p.deleted_at,
                  supervisor.display_name AS supervisor_name
           FROM public.profiles p
           LEFT JOIN public.profiles supervisor ON supervisor.id = p.supervisor_id
           WHERE p.user_id = ANY($1::uuid[])
           ORDER BY p.user_id`,
          [assigneeIds],
        );
        const profilesByUserId = new Map(profilesResult.rows.map((profile) => [profile.user_id, profile]));
        const invalidAssignees: string[] = [];
        for (const draft of parsed.data.visits) {
          const profile = profilesByUserId.get(draft.assigned_to_user_id);
          const visitType = draft.id ? existingById.get(draft.id)?.visit_type : "VENDEDOR";
          const roleAllowed = visitType === "SUPERVISOR_RELACIONAMENTO"
            ? profile?.role === "VENDEDOR" || hasSupervisorAccess(profile?.role)
            : profile?.role === "VENDEDOR";
          if (!profile || profile.is_inactive || profile.deleted_at !== null || !roleAllowed || !profile.display_name?.trim()) {
            invalidAssignees.push(draft.assigned_to_user_id);
          }
          if (profile?.role === "VENDEDOR" && !profile.supervisor_name?.trim()) {
            invalidAssignees.push(draft.assigned_to_user_id);
          }
        }
        if (invalidAssignees.length > 0) {
          return { kind: "invalid-assignee" as const, userIds: [...new Set(invalidAssignees)] };
        }

        const destinations = [...new Map(parsed.data.visits.map((draft) => {
          const profile = profilesByUserId.get(draft.assigned_to_user_id);
          if (!profile?.display_name) throw new Error(`Validated profile ${draft.assigned_to_user_id} lost its display name`);
          return [`${draft.assigned_to_user_id}:${draft.visit_date}`, {
            userId: draft.assigned_to_user_id,
            date: draft.visit_date,
            name: profile.display_name,
          }];
        })).values()].sort((left, right) =>
          left.userId.localeCompare(right.userId) || left.date.localeCompare(right.date),
        );
        const routeByAssignment = new Map<string, string>();
        for (const destination of destinations) {
          const route = await getOrCreateRoute(client, account, {
            assignedToUserId: destination.userId,
            visitDate: destination.date,
            assigneeName: destination.name,
            createdBy: account.id,
          });
          if (route.kind === "ambiguous") throw new ScheduleConflict("ambiguous-route", destination);
          routeByAssignment.set(`${destination.userId}:${destination.date}`, route.id);
        }

        const routeIdsToLock = [
          ...existingResult.rows.flatMap(({ route_id }) => route_id ? [route_id] : []),
          ...routeByAssignment.values(),
        ];
        if (routeIdsToLock.length > 0 && !await lockRoutes(client, routeIdsToLock)) {
          throw new Error(`A route disappeared while saving company schedule ${params.data.empresaId}`);
        }

        const completedConflicts = await client.query<{ id: string; assigned_to_user_id: string; visit_date: string }>(
          `SELECT id, assigned_to_user_id, visit_date::text
           FROM public.visits
           WHERE empresa_id = $1::uuid AND completed_at IS NOT NULL
             AND (assigned_to_user_id, visit_date) IN (
               SELECT requested.assigned_to_user_id, requested.visit_date::date
               FROM unnest($2::uuid[], $3::date[]) AS requested(assigned_to_user_id, visit_date)
             )
           ORDER BY assigned_to_user_id, visit_date, id`,
          [params.data.empresaId, parsed.data.visits.map(({ assigned_to_user_id }) => assigned_to_user_id), parsed.data.visits.map(({ visit_date }) => visit_date)],
        );
        if (completedConflicts.rows.length > 0) {
          throw new ScheduleConflict("completed-conflict", completedConflicts.rows);
        }

        const requestedIds = new Set(parsed.data.visits.flatMap(({ id }) => id ? [id] : []));
        const removals = existingResult.rows.filter(({ id }) => !requestedIds.has(id));
        const auditEntries: AuditEntry[] = [];
        for (const visit of removals) {
          const links = await client.query<{ supervisor_user_id: string; data: Record<string, unknown> }>(
            `DELETE FROM public.visit_supervisors link WHERE visit_id = $1::uuid
             RETURNING supervisor_user_id, to_jsonb(link) AS data`,
            [visit.id],
          );
          links.rows.forEach((link) => auditEntries.push({
            tableName: "visit_supervisors", recordId: `${visit.id}:${link.supervisor_user_id}`,
            action: "DELETE", oldData: link.data, newData: null,
          }));
          const register = await client.query<{ data: Record<string, unknown> }>(
            `DELETE FROM public.visit_supervisor_register register_row WHERE visit_id = $1::uuid
             RETURNING to_jsonb(register_row) AS data`,
            [visit.id],
          );
          if (register.rows[0]) auditEntries.push({
            tableName: "visit_supervisor_register", recordId: visit.id,
            action: "DELETE", oldData: register.rows[0].data, newData: null,
          });
          const deleted = await client.query<{ data: Record<string, unknown> }>(
            `DELETE FROM public.visits v WHERE id = $1::uuid RETURNING to_jsonb(v) AS data`,
            [visit.id],
          );
          if (!deleted.rows[0]) throw new Error(`Locked visit disappeared before schedule removal: ${visit.id}`);
          auditEntries.push({ tableName: "visits", recordId: visit.id, action: "DELETE", oldData: deleted.rows[0].data, newData: null });
        }

        const draftsById = new Map(parsed.data.visits.flatMap((draft) => draft.id ? [[draft.id, draft] as const] : []));
        const changedExisting = existingResult.rows.filter((visit) => {
          const draft = draftsById.get(visit.id);
          return draft && (visit.assigned_to_user_id !== draft.assigned_to_user_id || visit.visit_date !== draft.visit_date);
        });
        for (const visit of changedExisting) {
          await client.query(
            `UPDATE public.visits SET assigned_to_user_id = NULL, assigned_to_name = NULL, route_id = NULL, updated_at = now()
             WHERE id = $1::uuid`,
            [visit.id],
          );
        }

        for (const draft of parsed.data.visits) {
          const profile = profilesByUserId.get(draft.assigned_to_user_id);
          const assigneeName = profile?.display_name;
          if (!assigneeName) throw new Error(`Validated profile ${draft.assigned_to_user_id} has no display name`);
          const routeId = routeByAssignment.get(`${draft.assigned_to_user_id}:${draft.visit_date}`);
          if (!routeId) throw new Error(`Missing destination route for ${draft.assigned_to_user_id} on ${draft.visit_date}`);
          const stop = await ensureRouteStop(client, account, routeId, params.data.empresaId);
          if (stop.kind === "ambiguous") throw new ScheduleConflict("ambiguous-stop", { routeId });

          if (draft.id) {
            const previous = existingById.get(draft.id);
            if (!previous) throw new Error(`Validated scheduled visit disappeared: ${draft.id}`);
            const dateChanged = previous.visit_date !== draft.visit_date;
            const nextInstructions = dateChanged ? null : previous.data.instructions;
            const needsUpdate = previous.assigned_to_user_id !== draft.assigned_to_user_id
              || previous.assigned_to_name !== assigneeName
              || previous.visit_date !== draft.visit_date
              || previous.perfil_visita !== draft.perfil_visita
              || previous.perfil_visita_opcoes !== draft.perfil_visita_opcoes
              || previous.data.instructions !== nextInstructions
              || previous.route_id !== routeId;
            if (!needsUpdate) continue;
            const updated = await client.query<{ data: Record<string, unknown> }>(
              `UPDATE public.visits AS v
               SET assigned_to_user_id = $2::uuid, assigned_to_name = $3,
                   visit_date = $4::date, perfil_visita = $5, perfil_visita_opcoes = $6,
                   instructions = $7, route_id = $8::uuid, updated_at = now()
               WHERE id = $1::uuid
               RETURNING to_jsonb(v) AS data`,
              [draft.id, draft.assigned_to_user_id, assigneeName, draft.visit_date, draft.perfil_visita,
                draft.perfil_visita_opcoes, nextInstructions, routeId],
            );
            if (!updated.rows[0]) throw new Error(`Visit disappeared before schedule update: ${draft.id}`);
            auditEntries.push({ tableName: "visits", recordId: draft.id, action: "UPDATE", oldData: previous.data, newData: updated.rows[0].data });
          } else {
            const inserted = await client.query<{ id: string; data: Record<string, unknown> }>(
              `INSERT INTO public.visits AS v
                 (empresa_id, assigned_to_user_id, assigned_to_name, visit_date, perfil_visita,
                  perfil_visita_opcoes, instructions, route_id, visit_type, created_by)
               VALUES ($1::uuid, $2::uuid, $3, $4::date, $5, $6, NULL, $7::uuid, 'VENDEDOR', $8::uuid)
               RETURNING id, to_jsonb(v) AS data`,
              [params.data.empresaId, draft.assigned_to_user_id, assigneeName, draft.visit_date,
                draft.perfil_visita, draft.perfil_visita_opcoes, routeId, account.id],
            );
            const created = inserted.rows[0];
            if (!created) throw new Error(`Visit insert returned no row for company ${params.data.empresaId}`);
            auditEntries.push({ tableName: "visits", recordId: created.id, action: "INSERT", oldData: null, newData: created.data });
          }
        }

        const obsoleteRoutes = [...new Set([
          ...removals.flatMap(({ route_id }) => route_id ? [route_id] : []),
          ...changedExisting.flatMap(({ route_id }) => route_id ? [route_id] : []),
        ])].sort();
        for (const routeId of obsoleteRoutes) {
          await removeRouteStopIfUnused(client, account, routeId, params.data.empresaId);
        }

        const assignedProfiles = parsed.data.visits.map((draft) => profilesByUserId.get(draft.assigned_to_user_id));
        const vendorNames = [...new Set(assignedProfiles.flatMap((profile) => profile?.role === "VENDEDOR" && profile.display_name ? [profile.display_name] : []))].join(", ") || null;
        const supervisorNames = [...new Set(assignedProfiles.flatMap((profile) => {
          if (hasSupervisorAccess(profile?.role) && profile.display_name) return [profile.display_name];
          if (profile?.role === "VENDEDOR" && profile.supervisor_name) return [profile.supervisor_name];
          return [];
        }))].join(", ") || null;
        const profileValues = [...new Set(parsed.data.visits.map(({ perfil_visita }) => perfil_visita?.trim()).filter((value): value is string => Boolean(value)))];
        const companyUpdate = await client.query<{ data: Record<string, unknown> }>(
          `UPDATE public.empresas AS e
           SET visit_generated_at = CASE WHEN $2::boolean THEN COALESCE(e.visit_generated_at, now()) ELSE NULL END,
               vendedor = $3::text,
               supervisor = $4::text,
               perfil_visita = $5::text,
               updated_at = now()
           WHERE e.id = $1::uuid
             AND (e.visit_generated_at IS DISTINCT FROM CASE WHEN $2::boolean THEN COALESCE(e.visit_generated_at, now()) ELSE NULL END
                  OR e.vendedor IS DISTINCT FROM $3::text
                  OR e.supervisor IS DISTINCT FROM $4::text
                  OR e.perfil_visita IS DISTINCT FROM $5::text)
           RETURNING to_jsonb(e) AS data`,
          [params.data.empresaId, parsed.data.visits.length > 0, vendorNames, supervisorNames, profileValues.join(" • ") || null],
        );
        if (companyUpdate.rows[0]) {
          auditEntries.push({ tableName: "empresas", recordId: params.data.empresaId, action: "UPDATE", oldData: companyBefore, newData: companyUpdate.rows[0].data });
        }

        await writeAuditEntries(client, account, auditEntries);
        const companyAfter = await client.query<{ vendedor: string | null; supervisor: string | null; perfil_visita: string | null }>(
          "SELECT vendedor, supervisor, perfil_visita FROM public.empresas WHERE id = $1::uuid",
          [params.data.empresaId],
        );
        if (!companyAfter.rows[0]) throw new Error(`Locked company disappeared after schedule update: ${params.data.empresaId}`);
        return {
          kind: "saved" as const,
          created: parsed.data.visits.filter(({ id }) => !id).length,
          removed: removals.length,
          company: companyAfter.rows[0],
        };
      });

      if (result.kind === "empresa-not-found") return reply.code(404).send({ code: "EMPRESA_NOT_FOUND", message: "Empresa inexistente ou removida." });
      if (result.kind === "visit-not-found") return reply.code(409).send({ code: "AGENDA_SCHEDULE_STALE", message: "A lista de visitas mudou. Atualize a Agenda e tente novamente.", details: { visitIds: result.visitIds } });
      if (result.kind === "invalid-assignee") return reply.code(422).send({ code: "AGENDA_SCHEDULE_INVALID_ASSIGNEE", message: "Um ou mais responsáveis não possuem perfil ativo compatível ou supervisor ativo vinculado.", details: { userIds: result.userIds } });
      return reply.send({ created: result.created, removed: result.removed, company: result.company });
    } catch (error) {
      if (error instanceof ScheduleConflict) {
        if (error.kind === "ambiguous-route") return reply.code(409).send({ code: "AGENDA_SCHEDULE_AMBIGUOUS_ROUTE", message: "Existe mais de uma rota para o responsável nesta data. Corrija a duplicidade antes de salvar.", details: error.details });
        if (error.kind === "ambiguous-stop") return reply.code(409).send({ code: "AGENDA_SCHEDULE_AMBIGUOUS_STOP", message: "A rota possui mais de uma parada para esta empresa. Corrija a duplicidade antes de salvar.", details: error.details });
        return reply.code(409).send({ code: "AGENDA_SCHEDULE_COMPLETED_CONFLICT", message: "A empresa já possui visita concluída para um responsável e data selecionados.", details: { visits: error.details } });
      }
      if (typeof error === "object" && error !== null && "code" in error && "constraint" in error
        && error.code === "23505" && error.constraint === "visits_empresa_assignee_date_unique_idx") {
        return reply.code(409).send({ code: "AGENDA_SCHEDULE_UNIQUE_CONFLICT", message: "Outro agendamento foi gravado para a mesma empresa, responsável e data. Atualize a Agenda e revise o agendamento." });
      }
      throw error;
    }
  });
};
