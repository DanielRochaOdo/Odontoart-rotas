import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { writeAudit, type AuditTableName } from "../audit.js";
import { getOrCreateRoute, lockRoutes, removeRouteStopIfUnused } from "../routeOperations.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const reasonSchema = z.enum([
  "RETENCAO",
  "RELACIONAMENTO",
  "EMPRESA_INADIMPLENTE",
  "EVENTO_ODONTOMOVEL",
]);

const requestSchema = z.object({
  visit_date: z.iso.date(),
  generation_type: z.enum(["VENDEDOR", "SUPERVISOR"]),
  empresa_ids: z.array(z.uuid()).min(1).max(10_000),
  assignee_user_ids: z.array(z.uuid()).min(1).max(100),
  supervisor_reasons: z.array(z.object({ empresa_id: z.uuid(), reason: reasonSchema }).strict()).max(10_000),
}).strict().superRefine((value, context) => {
  if (new Set(value.empresa_ids).size !== value.empresa_ids.length) {
    context.addIssue({ code: "custom", path: ["empresa_ids"], message: "Company IDs must be unique." });
  }
  if (new Set(value.assignee_user_ids).size !== value.assignee_user_ids.length) {
    context.addIssue({ code: "custom", path: ["assignee_user_ids"], message: "Assignee IDs must be unique." });
  }
  const reasonIds = value.supervisor_reasons.map(({ empresa_id }) => empresa_id);
  const reasonIdSet = new Set(reasonIds);
  if (new Set(reasonIds).size !== reasonIds.length) {
    context.addIssue({ code: "custom", path: ["supervisor_reasons"], message: "Supervisor reasons must be unique per company." });
  }
  if (value.generation_type === "SUPERVISOR" && (
    reasonIds.length !== value.empresa_ids.length || value.empresa_ids.some((id) => !reasonIdSet.has(id))
  )) {
    context.addIssue({ code: "custom", path: ["supervisor_reasons"], message: "A valid supervisor reason is required for every company." });
  }
  if (value.generation_type === "VENDEDOR" && reasonIds.length > 0) {
    context.addIssue({ code: "custom", path: ["supervisor_reasons"], message: "Supervisor reasons are only valid for supervisor visits." });
  }
});

type AuditRecord = {
  record_id: string;
  action: "INSERT" | "UPDATE";
  old_data: unknown | null;
  new_data: unknown;
};

type ProfileRow = {
  user_id: string;
  role: "VENDEDOR" | "SUPERVISOR" | "ASSISTENTE" | "ADMIN";
  display_name: string | null;
  supervisor_name: string | null;
};

type VisitRow = {
  id: string;
  empresa_id: string;
  assigned_to_user_id: string;
  visit_type: string;
  completed_at: Date | string | null;
  data: Record<string, unknown>;
};

class GenerationConflict extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = "GenerationConflict";
  }
}

const writeAuditBatch = async (
  client: PoolClient,
  account: { id: string; display_name: string | null },
  tableName: AuditTableName,
  records: AuditRecord[],
) => {
  if (records.length === 0) return;
  await client.query(
    `INSERT INTO public.audit_logs
       (table_name, action, record_id, user_id, user_name, old_data, new_data)
     SELECT $2::text, item.action, item.record_id, $3::uuid, $4::text, item.old_data, item.new_data
     FROM jsonb_to_recordset($1::jsonb) AS item(
       record_id text, action text, old_data jsonb, new_data jsonb
     )`,
    [JSON.stringify(records), tableName, account.id, account.display_name],
  );
};

const dateLabel = (date: string) => {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year}`;
};

export const registerAgendaVisitGenerationRoutes = (app: FastifyInstance, database: Pool) => {
  app.post("/api/agenda/visits/generate", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "AGENDA_GENERATION_FORBIDDEN", message: "Apenas supervisores e assistentes podem gerar visitas." });
    }

    const parsed = requestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_AGENDA_GENERATION",
        message: "Os dados para gerar as visitas são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }
    if (parsed.data.generation_type === "SUPERVISOR" && !hasSupervisorAccess(account.role)) {
      return reply.code(403).send({ code: "SUPERVISOR_GENERATION_FORBIDDEN", message: "Somente supervisores podem gerar visitas de relacionamento." });
    }
    try {
      const result = await withTransaction(database, async (client) => {
        const { empresa_ids: empresaIds, assignee_user_ids: assigneeIds, visit_date: visitDate } = parsed.data;
        const type = parsed.data.generation_type === "SUPERVISOR"
          ? "SUPERVISOR_RELACIONAMENTO"
          : "VENDEDOR";
        const reasonsByEmpresa = new Map(parsed.data.supervisor_reasons.map(({ empresa_id, reason }) => [empresa_id, reason]));
        const reasonValues = empresaIds.map((id) => reasonsByEmpresa.get(id) ?? null);

        await client.query(
          "SELECT user_id FROM public.profiles WHERE user_id = ANY($1::uuid[]) ORDER BY user_id FOR KEY SHARE",
          [assigneeIds],
        );
        const profilesResult = await client.query<ProfileRow & { is_inactive: boolean; deleted_at: Date | null }>(
          `SELECT requested.user_id,
                  p.role,
                  p.display_name,
                  CASE WHEN supervisor.is_inactive = false AND supervisor.deleted_at IS NULL
                       THEN supervisor.display_name END AS supervisor_name,
                  p.is_inactive,
                  p.deleted_at
           FROM unnest($1::uuid[]) WITH ORDINALITY AS requested(user_id, item_order)
           JOIN public.profiles p ON p.user_id = requested.user_id
           LEFT JOIN public.profiles supervisor ON supervisor.id = p.supervisor_id
           ORDER BY requested.item_order`,
          [assigneeIds],
        );
        if (profilesResult.rows.length !== assigneeIds.length || profilesResult.rows.some((profile) =>
          !profile.role || profile.is_inactive || profile.deleted_at !== null ||
          (parsed.data.generation_type === "VENDEDOR" ? profile.role !== "VENDEDOR" : !hasSupervisorAccess(profile.role))
        )) {
          throw new GenerationConflict(
            "AGENDA_ASSIGNEE_INVALID",
            "Um ou mais responsáveis não possuem perfil ativo compatível com o tipo de visita.",
            { assigneeIds },
          );
        }
        const profiles = profilesResult.rows;
        if (parsed.data.generation_type === "VENDEDOR" && profiles.some((profile) => !profile.supervisor_name)) {
          throw new GenerationConflict(
            "AGENDA_VENDOR_SUPERVISOR_INVALID",
            "Um ou mais vendedores não possuem um supervisor ativo vinculado.",
            { assigneeIds: profiles.filter((profile) => !profile.supervisor_name).map(({ user_id }) => user_id) },
          );
        }

        const existingVisits = await client.query<{
          id: string;
          empresa_id: string;
          assigned_to_user_id: string;
          visit_type: string;
          completed_at: Date | string | null;
          data: Record<string, unknown>;
        }>(
          `SELECT id, empresa_id, assigned_to_user_id, visit_type, completed_at, to_jsonb(v) AS data
           FROM public.visits v
           WHERE empresa_id = ANY($1::uuid[])
             AND assigned_to_user_id = ANY($2::uuid[])
             AND visit_date = $3::date
           ORDER BY empresa_id, assigned_to_user_id
           FOR UPDATE`,
          [empresaIds, assigneeIds, visitDate],
        );
        const completedVisits = existingVisits.rows.filter((visit) => visit.completed_at !== null);
        if (completedVisits.length > 0) {
          throw new GenerationConflict(
            "AGENDA_VISIT_ALREADY_COMPLETED",
            "A geração foi cancelada porque já existem visitas concluídas para parte da seleção e data. Remova essas empresas da seleção antes de continuar.",
            { count: completedVisits.length, visits: completedVisits.slice(0, 20).map(({ id, empresa_id, assigned_to_user_id }) => ({ id, empresa_id, assigned_to_user_id })) },
          );
        }
        const wrongTypeVisits = existingVisits.rows.filter((visit) => visit.visit_type !== type);
        if (wrongTypeVisits.length > 0) {
          throw new GenerationConflict(
            "AGENDA_VISIT_TYPE_CONFLICT",
            "A geração foi cancelada porque existem visitas do tipo contrário na mesma data. Resolva essas visitas antes de continuar.",
            { count: wrongTypeVisits.length, visits: wrongTypeVisits.slice(0, 20).map(({ id, empresa_id, assigned_to_user_id, visit_type }) => ({ id, empresa_id, assigned_to_user_id, visit_type })) },
          );
        }
        const oldVisitsByKey = new Map(existingVisits.rows.map((visit) => [`${visit.empresa_id}:${visit.assigned_to_user_id}`, visit.data]));

        const orderedProfiles = [...profiles].sort((left, right) => left.user_id.localeCompare(right.user_id));
        for (const profile of orderedProfiles) {
          await client.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::date::text, 0))",
            [profile.user_id, visitDate],
          );
        }

        await client.query(
          "SELECT id FROM public.empresas WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE",
          [empresaIds],
        );
        await client.query(
          "SELECT empresa_id FROM public.queue_release_controls WHERE empresa_id = ANY($1::uuid[]) ORDER BY empresa_id FOR KEY SHARE",
          [empresaIds],
        );
        const companies = await client.query<{
          id: string;
          perfil_visita: string | null;
          unavailable: boolean;
          queue_blocked: boolean;
        }>(
          `SELECT requested.id,
                  e.perfil_visita,
                  (e.id IS NULL OR e.deleted_at IS NOT NULL) AS unavailable,
                  (q.empresa_id IS NOT NULL AND NOT (
                    q.state = 'RELEASED_MANUAL'
                    OR (
                      (q.state <> 'BLOCKED_MANUAL'
                       OR (q.manual_block_until IS NOT NULL AND q.manual_block_until <= now()))
                      AND q.eligible_at <= now()
                      AND q.eligible_at < TIMESTAMPTZ '2026-06-02 00:00:00-03'
                    )
                  )) AS queue_blocked
           FROM unnest($1::uuid[]) AS requested(id)
           LEFT JOIN public.empresas e ON e.id = requested.id
           LEFT JOIN public.queue_release_controls q ON q.empresa_id = requested.id
           ORDER BY requested.id`,
          [empresaIds],
        );
        const unavailable = companies.rows.filter((row) => row.unavailable).map(({ id }) => id);
        const blocked = companies.rows.filter((row) => !row.unavailable && row.queue_blocked).map(({ id }) => id);
        if (unavailable.length || blocked.length) {
          throw new GenerationConflict(
            "AGENDA_COMPANIES_UNAVAILABLE",
            "A seleção mudou: há empresas removidas ou bloqueadas para geração. Atualize a Agenda e revise a seleção.",
            { unavailableCount: unavailable.length, unavailableIds: unavailable.slice(0, 20), blockedCount: blocked.length, blockedIds: blocked.slice(0, 20) },
          );
        }

        const routeByAssignee = new Map<string, string>();
        for (const profile of profiles) {
          const assigneeName = profile.display_name ?? profile.user_id;
          const routeName = parsed.data.generation_type === "SUPERVISOR"
            ? `Visitas Supervisor ${dateLabel(visitDate)} - ${assigneeName}`
            : `Visitas ${dateLabel(visitDate)} - ${assigneeName}`;
          const route = await getOrCreateRoute(client, account, {
            assignedToUserId: profile.user_id,
            visitDate,
            assigneeName,
            routeName,
            createdBy: account.id,
          });
          if (route.kind === "ambiguous") {
            throw new GenerationConflict(
              "AGENDA_ROUTE_AMBIGUOUS",
              "Há mais de uma rota para um responsável nesta data. Corrija as rotas duplicadas antes de gerar visitas.",
              { assigneeUserId: profile.user_id, visitDate },
            );
          }
          routeByAssignee.set(profile.user_id, route.id);
        }
        const routeIds = Array.from(routeByAssignee.values());
        if (!await lockRoutes(client, routeIds)) {
          throw new Error(`A route disappeared while generating Agenda visits for ${visitDate}`);
        }

        const duplicateStops = await client.query<{ route_id: string; empresa_id: string; stop_count: string }>(
          `SELECT route_id, empresa_id, count(*)::text AS stop_count
           FROM public.route_stops
           WHERE route_id = ANY($1::uuid[]) AND empresa_id = ANY($2::uuid[])
           GROUP BY route_id, empresa_id
           HAVING count(*) > 1
           ORDER BY route_id, empresa_id`,
          [routeIds, empresaIds],
        );
        if (duplicateStops.rows.length > 0) {
          throw new GenerationConflict(
            "AGENDA_ROUTE_STOPS_AMBIGUOUS",
            "Há empresas repetidas nas paradas de uma rota. Corrija as duplicidades antes de gerar visitas.",
            { duplicates: duplicateStops.rows.slice(0, 20) },
          );
        }

        const routeStopAudits: AuditRecord[] = [];
        for (const profile of profiles) {
          const routeId = routeByAssignee.get(profile.user_id);
          if (!routeId) throw new Error(`Missing route for assignee ${profile.user_id}`);
          const existingOrder = await client.query<{ last_order: string; matching_stop_count: string }>(
            `SELECT COALESCE(max(stop_order), 0)::text AS last_order,
                    count(*) FILTER (WHERE empresa_id = ANY($2::uuid[]))::text AS matching_stop_count
             FROM public.route_stops WHERE route_id = $1::uuid`,
            [routeId, empresaIds],
          );
          const lastOrder = Number(existingOrder.rows[0]?.last_order);
          const matchingStopCount = Number(existingOrder.rows[0]?.matching_stop_count);
          const missingStopCount = empresaIds.length - matchingStopCount;
          if (!Number.isSafeInteger(lastOrder) || !Number.isSafeInteger(matchingStopCount) || missingStopCount < 0 || lastOrder + missingStopCount > 2_147_483_647) {
            throw new GenerationConflict("AGENDA_ROUTE_STOP_ORDER_LIMIT", "A ordem das paradas excederia o limite suportado.", { routeId, lastOrder, matchingStopCount });
          }
          const insertedStops = await client.query<{ id: string; empresa_id: string; data: Record<string, unknown> }>(
            `WITH requested AS (
               SELECT empresa_id, item_order
               FROM unnest($2::uuid[]) WITH ORDINALITY AS selected(empresa_id, item_order)
             ), numbered AS (
               SELECT requested.empresa_id,
                      $3::bigint + row_number() OVER (ORDER BY requested.item_order) AS stop_order
               FROM requested
               WHERE NOT EXISTS (
                 SELECT 1 FROM public.route_stops existing
                 WHERE existing.route_id = $1::uuid AND existing.empresa_id = requested.empresa_id
               )
             )
             INSERT INTO public.route_stops AS s (route_id, empresa_id, stop_order)
             SELECT $1::uuid, numbered.empresa_id, numbered.stop_order::integer
             FROM numbered
             RETURNING s.id, s.empresa_id, to_jsonb(s) AS data`,
            [routeId, empresaIds, lastOrder],
          );
          routeStopAudits.push(...insertedStops.rows.map((stop) => ({
            record_id: stop.id,
            action: "INSERT" as const,
            old_data: null,
            new_data: stop.data,
          })));
        }
        await writeAuditBatch(client, account, "route_stops", routeStopAudits);

        const visitAudits: AuditRecord[] = [];
        const visitsByAssignee = new Map<string, VisitRow[]>();
        for (const profile of profiles) {
          const routeId = routeByAssignee.get(profile.user_id);
          if (!routeId) throw new Error(`Missing route for assignee ${profile.user_id}`);
          const assignedName = profile.display_name ?? profile.user_id;
          const upserted = await client.query<VisitRow>(
            `INSERT INTO public.visits AS current_visit
               (empresa_id, assigned_to_user_id, assigned_to_name, visit_date, perfil_visita,
                instructions, route_id, visit_type, supervisor_reason, created_by)
             SELECT requested.empresa_id,
                    $3::uuid,
                    $4::text,
                    $5::date,
                    e.perfil_visita,
                    NULL,
                    $6::uuid,
                    $7::text,
                    requested.supervisor_reason,
                    $8::uuid
             FROM unnest($1::uuid[], $2::text[]) WITH ORDINALITY
                    AS requested(empresa_id, supervisor_reason, item_order)
             JOIN public.empresas e ON e.id = requested.empresa_id
             ON CONFLICT (empresa_id, assigned_to_user_id, visit_date) DO UPDATE SET
               assigned_to_name = EXCLUDED.assigned_to_name,
               perfil_visita = EXCLUDED.perfil_visita,
               instructions = EXCLUDED.instructions,
               route_id = EXCLUDED.route_id,
               visit_type = EXCLUDED.visit_type,
               supervisor_reason = EXCLUDED.supervisor_reason,
               created_by = EXCLUDED.created_by,
               updated_at = now()
             WHERE current_visit.completed_at IS NULL
             RETURNING current_visit.id, current_visit.empresa_id, current_visit.assigned_to_user_id,
                       current_visit.visit_type, current_visit.completed_at, to_jsonb(current_visit) AS data`,
            [empresaIds, reasonValues, profile.user_id, assignedName, visitDate, routeId, type, account.id],
          );
          if (upserted.rows.length !== empresaIds.length) {
            throw new Error(`Expected ${empresaIds.length} generated visits for assignee ${profile.user_id}; wrote ${upserted.rows.length}`);
          }
          visitsByAssignee.set(profile.user_id, upserted.rows);
          visitAudits.push(...upserted.rows.map((visit) => {
            const key = `${visit.empresa_id}:${visit.assigned_to_user_id}`;
            const oldData = oldVisitsByKey.get(key) ?? null;
            return { record_id: visit.id, action: oldData ? "UPDATE" as const : "INSERT" as const, old_data: oldData, new_data: visit.data };
          }));
          for (const visit of upserted.rows) {
            const oldData = oldVisitsByKey.get(`${visit.empresa_id}:${visit.assigned_to_user_id}`);
            const previousRouteId = typeof oldData?.route_id === "string" ? oldData.route_id : null;
            if (previousRouteId && previousRouteId !== routeId) {
              await removeRouteStopIfUnused(client, account, previousRouteId, visit.empresa_id);
            }
          }

          if (type === "SUPERVISOR_RELACIONAMENTO") {
            const links = await client.query<{ visit_id: string; supervisor_user_id: string; data: Record<string, unknown> }>(
              `INSERT INTO public.visit_supervisors AS link (visit_id, supervisor_user_id, created_by)
               SELECT generated.id, $2::uuid, $3::uuid
               FROM unnest($1::uuid[]) AS generated(id)
               ON CONFLICT (visit_id, supervisor_user_id) DO NOTHING
               RETURNING link.visit_id, link.supervisor_user_id, to_jsonb(link) AS data`,
              [upserted.rows.map(({ id }) => id), profile.user_id, account.id],
            );
            await writeAuditBatch(client, account, "visit_supervisors", links.rows.map((link) => ({
              record_id: `${link.visit_id}:${link.supervisor_user_id}`,
              action: "INSERT" as const,
              old_data: null,
              new_data: link.data,
            })));
          }
        }
        await writeAuditBatch(client, account, "visits", visitAudits);

        const vendorNames = parsed.data.generation_type === "VENDEDOR"
          ? Array.from(new Set(profiles.map((profile) => profile.display_name ?? profile.user_id))).join(", ")
          : null;
        const supervisorNames = parsed.data.generation_type === "SUPERVISOR"
          ? profiles.map((profile) => profile.display_name ?? profile.user_id).join(", ")
          : Array.from(new Set(profiles.map((profile) => profile.supervisor_name).filter((name): name is string => Boolean(name)))).join(", ");
        const previousCompanies = await client.query<{ id: string; data: Record<string, unknown> }>(
          `SELECT id, to_jsonb(e) AS data FROM public.empresas e
           WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
          [empresaIds],
        );
        const oldCompaniesById = new Map(previousCompanies.rows.map((company) => [company.id, company.data]));
        const updatedCompanies = await client.query<{ id: string; data: Record<string, unknown> }>(
          `UPDATE public.empresas AS e
           SET visit_generated_at = ($2::date + time '12:00') AT TIME ZONE 'America/Fortaleza',
               vendedor = CASE WHEN $3::boolean THEN $4::text ELSE e.vendedor END,
               supervisor = $5::text,
               updated_at = now()
           WHERE e.id = ANY($1::uuid[])
             AND (
               e.visit_generated_at IS DISTINCT FROM (($2::date + time '12:00') AT TIME ZONE 'America/Fortaleza')
               OR ($3::boolean AND e.vendedor IS DISTINCT FROM $4::text)
               OR e.supervisor IS DISTINCT FROM $5::text
             )
           RETURNING e.id, to_jsonb(e) AS data`,
          [empresaIds, visitDate, parsed.data.generation_type === "VENDEDOR", vendorNames, supervisorNames || null],
        );
        await writeAuditBatch(client, account, "empresas", updatedCompanies.rows.map((company) => ({
          record_id: company.id,
          action: "UPDATE" as const,
          old_data: oldCompaniesById.get(company.id) ?? null,
          new_data: company.data,
        })));

        const generatedCount = Array.from(visitsByAssignee.values()).reduce((total, rows) => total + rows.length, 0);
        return { generated_visits: generatedCount, routes: routeIds.length, companies: empresaIds.length };
      });
      return reply.send(result);
    } catch (error) {
      if (error instanceof GenerationConflict) {
        return reply.code(409).send({ code: error.code, message: error.message, details: error.details });
      }
      throw error;
    }
  });
};
