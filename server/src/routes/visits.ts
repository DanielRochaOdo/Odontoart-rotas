import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";
import { getVendorAgendaVisibility } from "../vendorAgendaVisibility.js";
import { withReadOnlySnapshot, withRepeatableReadTransaction } from "../transaction.js";
import { writeAudit } from "../audit.js";

const monthSummaryQuerySchema = z.object({
  startDate: z.iso.date(),
  endDateExclusive: z.iso.date(),
  assignedToUserId: z.string().uuid().optional(),
  visitType: z.enum(["VENDEDOR", "SUPERVISOR_RELACIONAMENTO"]).optional(),
  completedOnly: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
}).strict().superRefine((value, context) => {
  const startDate = new Date(`${value.startDate}T00:00:00.000Z`);
  const expectedEndDate = new Date(startDate);
  expectedEndDate.setUTCDate(1);
  expectedEndDate.setUTCMonth(expectedEndDate.getUTCMonth() + 1);
  const expectedEndDateExclusive = expectedEndDate.toISOString().slice(0, 10);
  if (value.startDate.slice(-2) !== "01" || value.endDateExclusive !== expectedEndDateExclusive) {
    context.addIssue({ code: "custom", message: "The interval must be exactly one calendar month." });
  }
});
const changeRevisionQuerySchema = z.object({
  startDate: z.iso.date(),
  endDateExclusive: z.iso.date(),
}).strict().superRefine((value, context) => {
  const startDate = new Date(`${value.startDate}T00:00:00.000Z`);
  const expectedEndDate = new Date(startDate);
  expectedEndDate.setUTCMonth(expectedEndDate.getUTCMonth() + 1);
  if (value.startDate.slice(-2) !== "01" || value.endDateExclusive !== expectedEndDate.toISOString().slice(0, 10)) {
    context.addIssue({ code: "custom", message: "The interval must be exactly one calendar month." });
  }
});
const visitListQuerySchema = z.object({
  startDate: z.iso.date(),
  endDateExclusive: z.iso.date(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(250).default(250),
  empresaId: z.string().uuid().optional(),
  assignedToUserId: z.string().uuid().optional(),
  visitType: z.enum(["VENDEDOR", "SUPERVISOR_RELACIONAMENTO"]).optional(),
  completedOnly: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
}).strict().superRefine((value, context) => {
  const start = Date.parse(`${value.startDate}T00:00:00.000Z`);
  const end = Date.parse(`${value.endDateExclusive}T00:00:00.000Z`);
  const rangeDays = (end - start) / 86_400_000;
  if (!Number.isInteger(rangeDays) || rangeDays < 1 || rangeDays > 31) {
    context.addIssue({ code: "custom", message: "The interval must span between 1 and 31 days." });
  }
});
const visitIdParamsSchema = z.object({ visitId: z.string().uuid() }).strict();
const noVisitBodySchema = z.object({
  reason: z.enum([
    "NAO AUTORIZADO",
    "NAO CHEGOU A TEMPO",
    "ENDERECO NAO LOCALIZADO",
    "AUSENTE NO DIA",
  ]),
  observation: z.string().trim().transform((value) => value || null).nullable().optional(),
}).strict();
const supervisorVisitRegisterSchema = z.object({
  quantidade_funcionarios: z.number().int().min(0).max(2_147_483_647),
  descricao_visita: z.enum([
    "REUNIAO_REALIZADA",
    "VISITA_MARCADA",
    "VISITA_PENDENTE",
    "VISITA_NAO_AUTORIZADA",
    "DUVIDAS_SOBRE_PORTAL_PLANO",
    "LISTA_SOLICITADA",
    "LISTA_RECEBIDA",
    "ODONTOMOVEL_ALINHADO",
    "ACAO_SIPAT_REALIZADA",
    "RETENCAO_REALIZADA",
    "RETENCAO_SEM_SUCESSO",
    "CANCELAMENTO_SOLICITADO",
  ]),
  pessoa_contato_mesma: z.boolean(),
  pessoa: z.string().trim().nullable().optional(),
  contato: z.string().trim().nullable().optional(),
}).strict();
const completeVisitBodySchema = z.object({
  completed_vidas: z.number().int().min(0).max(2_147_483_647).nullable(),
  perfil_visita: z.string().trim().min(1),
  perfil_visita_opcoes: z.string().nullable().optional(),
  visit_time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/).nullable().optional(),
  register_mode: z.enum(["PADRAO", "SUPERVISOR_DIFERENCIADO"]),
  supervisor_register: supervisorVisitRegisterSchema.optional(),
}).strict().superRefine((value, context) => {
  const differentiated = value.register_mode === "SUPERVISOR_DIFERENCIADO";
  if (!differentiated && value.completed_vidas === null) {
    context.addIssue({ code: "custom", path: ["completed_vidas"], message: "This field is required for a standard visit registration." });
  }
  if (differentiated) {
    if (!value.visit_time) {
      context.addIssue({ code: "custom", path: ["visit_time"], message: "A visit time is required for a differentiated supervisor registration." });
    }
    if (!value.supervisor_register) {
      context.addIssue({ code: "custom", path: ["supervisor_register"], message: "Supervisor registration details are required." });
    } else {
      if (value.completed_vidas !== null && value.supervisor_register.quantidade_funcionarios < value.completed_vidas) {
        context.addIssue({ code: "custom", path: ["supervisor_register", "quantidade_funcionarios"], message: "Employee count cannot be less than lives." });
      }
      if (!value.supervisor_register.pessoa_contato_mesma && (!value.supervisor_register.pessoa?.trim() || !value.supervisor_register.contato?.trim())) {
        context.addIssue({ code: "custom", path: ["supervisor_register"], message: "Person and contact are required when company contact details differ." });
      }
    }
  } else if (value.supervisor_register) {
    context.addIssue({ code: "custom", path: ["supervisor_register"], message: "Differentiated supervisor details require SUPERVISOR_DIFERENCIADO mode." });
  }
});

type MonthSummaryRow = {
  visit_day: string;
  total_visits: string;
  completed_visits: string;
};

type VisitListResult = {
  total: string;
  data: Record<string, unknown>[] | null;
};

export const registerVisitRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/visits/change-revision", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE" && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "VISIT_CHANGE_REVISION_FORBIDDEN", message: "Perfil sem acesso ao estado de atualizacao das visitas." });
    }
    const parsed = changeRevisionQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({
      code: "INVALID_VISIT_CHANGE_REVISION_QUERY",
      message: "O intervalo para verificar atualizacoes precisa ser um mes civil valido.",
    });
    const result = await database.query<{ revision: string }>(
      `SELECT COALESCE(sum(revision), 0)::text AS revision
       FROM public.visit_change_state
       WHERE visit_month >= date_trunc('month', $1::date)::date
         AND visit_month < $2::date`,
      [parsed.data.startDate, parsed.data.endDateExclusive],
    );
    return reply.send({ revision: result.rows[0].revision });
  });

  app.patch("/api/visits/:visitId/complete", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE" && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "VISIT_UPDATE_FORBIDDEN", message: "Perfil sem permissão para registrar visitas." });
    }
    const params = visitIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "INVALID_VISIT_ID", message: "Identificador da visita inválido." });
    const parsed = completeVisitBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_VISIT_COMPLETION",
        message: "Os dados de conclusão da visita são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const result = await withRepeatableReadTransaction(database, async (client) => {
      const selected = await client.query<{ data: Record<string, unknown> }>(
        "SELECT to_jsonb(v) AS data FROM public.visits v WHERE v.id = $1::uuid FOR UPDATE",
        [params.data.visitId],
      );
      const previous = selected.rows[0]?.data;
      if (!previous) return { kind: "not-found" as const };

      if (account.role === "VENDEDOR") {
        const visibility = await getVendorAgendaVisibility(client, account);
        const assignedToAccount = previous.assigned_to_user_id === account.id ||
          (account.display_name !== null && previous.assigned_to_name === account.display_name);
        if (!assignedToAccount || previous.visit_type !== "VENDEDOR") return { kind: "forbidden" as const };
        if (String(previous.visit_date) > visibility.max_visible_date) return { kind: "date-not-released" as const };
      }
      if (previous.completed_at !== null) return { kind: "already-completed" as const };
      if (parsed.data.register_mode === "SUPERVISOR_DIFERENCIADO" && previous.visit_type !== "SUPERVISOR_RELACIONAMENTO") {
        return { kind: "invalid-register-mode" as const };
      }

      const companyId = typeof previous.empresa_id === "string" ? previous.empresa_id : null;
      let previousCompany: Record<string, unknown> | null = null;
      let latestCompanyVisitDate: string | null = null;
      if (companyId) {
        const company = await client.query<{ data: Record<string, unknown>; latest_visit_date: string | null }>(
          `SELECT to_jsonb(e) AS data,
                  (e.data_da_ultima_visita AT TIME ZONE 'America/Fortaleza')::date::text AS latest_visit_date
           FROM public.empresas e
           WHERE e.id = $1::uuid
           FOR UPDATE`,
          [companyId],
        );
        const companyRow = company.rows[0];
        if (!companyRow) throw new Error(`Visit ${params.data.visitId} references missing canonical company ${companyId}`);
        previousCompany = companyRow.data;
        latestCompanyVisitDate = companyRow.latest_visit_date;
      }

      const updatedVisit = await client.query<{ data: Record<string, unknown> }>(
        `UPDATE public.visits AS v
         SET completed_at = now(),
             completed_vidas = $2::integer,
             perfil_visita = $3,
             perfil_visita_opcoes = $4,
             visit_time = $5::time,
             register_mode = $6,
             registered_by_user_id = $7::uuid,
             no_visit_reason = NULL,
             no_visit_observation = NULL,
             updated_at = now()
         WHERE v.id = $1::uuid
         RETURNING to_jsonb(v) AS data`,
        [
          params.data.visitId,
          parsed.data.completed_vidas,
          parsed.data.perfil_visita,
          parsed.data.perfil_visita_opcoes ?? null,
          parsed.data.visit_time ?? null,
          parsed.data.register_mode,
          account.id,
        ],
      );
      const nextVisit = updatedVisit.rows[0]?.data;
      if (!nextVisit) throw new Error(`Locked visit disappeared before completion: ${params.data.visitId}`);
      await writeAudit(client, account, "visits", "UPDATE", params.data.visitId, previous, nextVisit);

      if (previous.visit_type === "SUPERVISOR_RELACIONAMENTO") {
        const priorRegister = await client.query<{ data: Record<string, unknown> }>(
          "SELECT to_jsonb(r) AS data FROM public.visit_supervisor_register r WHERE r.visit_id = $1::uuid FOR UPDATE",
          [params.data.visitId],
        );
        const oldRegister = priorRegister.rows[0]?.data ?? null;
        if (parsed.data.register_mode === "SUPERVISOR_DIFERENCIADO") {
          const register = parsed.data.supervisor_register;
          if (!register) throw new Error(`Validated supervisor registration is missing for visit ${params.data.visitId}`);
          const savedRegister = await client.query<{ data: Record<string, unknown> }>(
            `INSERT INTO public.visit_supervisor_register AS current_register
               (visit_id, quantidade_vidas, quantidade_funcionarios, descricao_visita,
                pessoa_contato_mesma, pessoa, contato, updated_at, updated_by_user_id)
             VALUES ($1::uuid, $2::integer, $3::integer, $4, $5, $6, $7, now(), $8::uuid)
             ON CONFLICT (visit_id) DO UPDATE SET
               quantidade_vidas = EXCLUDED.quantidade_vidas,
               quantidade_funcionarios = EXCLUDED.quantidade_funcionarios,
               descricao_visita = EXCLUDED.descricao_visita,
               pessoa_contato_mesma = EXCLUDED.pessoa_contato_mesma,
               pessoa = EXCLUDED.pessoa,
               contato = EXCLUDED.contato,
               updated_at = EXCLUDED.updated_at,
               updated_by_user_id = EXCLUDED.updated_by_user_id
             RETURNING to_jsonb(current_register) AS data`,
            [
              params.data.visitId,
              parsed.data.completed_vidas,
              register.quantidade_funcionarios,
              register.descricao_visita,
              register.pessoa_contato_mesma,
              register.pessoa_contato_mesma ? null : register.pessoa ?? null,
              register.pessoa_contato_mesma ? null : register.contato ?? null,
              account.id,
            ],
          );
          const nextRegister = savedRegister.rows[0]?.data;
          if (!nextRegister) throw new Error(`Supervisor registration upsert returned no row for visit ${params.data.visitId}`);
          await writeAudit(
            client,
            account,
            "visit_supervisor_register",
            oldRegister ? "UPDATE" : "INSERT",
            params.data.visitId,
            oldRegister,
            nextRegister,
          );
        } else if (oldRegister) {
          const removedRegister = await client.query<{ data: Record<string, unknown> }>(
            `DELETE FROM public.visit_supervisor_register AS r
             WHERE r.visit_id = $1::uuid
             RETURNING to_jsonb(r) AS data`,
            [params.data.visitId],
          );
          const oldData = removedRegister.rows[0]?.data;
          if (!oldData) throw new Error(`Supervisor registration disappeared before deletion for visit ${params.data.visitId}`);
          await writeAudit(client, account, "visit_supervisor_register", "DELETE", params.data.visitId, oldData, null);
        }
      }

      let nextCompany: Record<string, unknown> | null = null;
      if (companyId && previousCompany) {
        const profile = await client.query<{ perfil_visita: string | null }>(
          `WITH profile_items AS (
             SELECT public.normalize_upper(split_item) AS item
             FROM public.visits v
             CROSS JOIN LATERAL regexp_split_to_table(
               coalesce(nullif(trim(v.perfil_visita), ''), nullif(trim(v.perfil_visita_opcoes), ''), ''),
               ',[[:space:]]*'
             ) AS split_item
             WHERE v.empresa_id = $1::uuid
               AND coalesce(v.perfil_visita, v.perfil_visita_opcoes) IS NOT NULL
           )
           SELECT string_agg(DISTINCT item, ', ' ORDER BY item) AS perfil_visita
           FROM profile_items
           WHERE item IS NOT NULL`,
          [companyId],
        );
        const profileValue = profile.rows[0]?.perfil_visita ?? null;
        const updateLatestVisit = latestCompanyVisitDate === null || latestCompanyVisitDate <= String(previous.visit_date);
        const updateCompanyContact = parsed.data.register_mode === "SUPERVISOR_DIFERENCIADO" &&
          parsed.data.supervisor_register?.pessoa_contato_mesma === false;
        const updatedCompany = await client.query<{ data: Record<string, unknown> }>(
          `UPDATE public.empresas AS e
           SET pessoa = CASE WHEN $2::boolean THEN $3::text ELSE e.pessoa END,
               contato = CASE WHEN $2::boolean THEN $4::text ELSE e.contato END,
               data_da_ultima_visita = CASE
                 WHEN $5::boolean THEN $6::date::timestamp AT TIME ZONE 'America/Fortaleza'
                 ELSE e.data_da_ultima_visita
               END,
               visit_completed_vidas = CASE WHEN $5::boolean THEN $7::integer ELSE e.visit_completed_vidas END,
               perfil_visita = CASE WHEN $8::text IS NOT NULL THEN $8::text ELSE e.perfil_visita END,
               updated_at = now()
           WHERE e.id = $1::uuid
             AND (
               ($2::boolean AND (e.pessoa IS DISTINCT FROM $3::text OR e.contato IS DISTINCT FROM $4::text))
               OR ($5::boolean AND (
                 e.data_da_ultima_visita IS DISTINCT FROM ($6::date::timestamp AT TIME ZONE 'America/Fortaleza')
                 OR e.visit_completed_vidas IS DISTINCT FROM $7::integer
               ))
               OR ($8::text IS NOT NULL AND e.perfil_visita IS DISTINCT FROM $8::text)
             )
           RETURNING to_jsonb(e) AS data`,
          [
            companyId,
            updateCompanyContact,
            updateCompanyContact ? parsed.data.supervisor_register?.pessoa ?? null : null,
            updateCompanyContact ? parsed.data.supervisor_register?.contato ?? null : null,
            updateLatestVisit,
            previous.visit_date,
            parsed.data.completed_vidas,
            profileValue,
          ],
        );
        nextCompany = updatedCompany.rows[0]?.data ?? null;
        if (nextCompany) {
          await writeAudit(client, account, "empresas", "UPDATE", companyId, previousCompany, nextCompany);
        }
      }

      return { kind: "completed" as const, visit: nextVisit, empresa: nextCompany };
    });

    if (result.kind === "not-found") return reply.code(404).send({ code: "VISIT_NOT_FOUND", message: "Visita não encontrada." });
    if (result.kind === "forbidden") return reply.code(403).send({ code: "VISIT_UPDATE_FORBIDDEN", message: "A visita não pertence a este vendedor." });
    if (result.kind === "date-not-released") return reply.code(403).send({ code: "VISIT_DATE_NOT_RELEASED", message: "A data da visita ainda não está liberada para este vendedor." });
    if (result.kind === "already-completed") return reply.code(409).send({ code: "VISIT_ALREADY_COMPLETED", message: "A visita já foi registrada e não pode receber outro resultado." });
    if (result.kind === "invalid-register-mode") return reply.code(422).send({ code: "INVALID_VISIT_REGISTER_MODE", message: "O modo diferenciado é exclusivo para visitas de relacionamento do supervisor." });
    return reply.send({ data: result });
  });

  app.patch("/api/visits/:visitId/no-visit", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE" && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "VISIT_UPDATE_FORBIDDEN", message: "Perfil sem permissão para registrar visitas." });
    }
    const params = visitIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ code: "INVALID_VISIT_ID", message: "Identificador da visita inválido." });
    }
    const parsed = noVisitBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_NO_VISIT_REGISTRATION",
        message: "Os dados do registro de visita não realizada são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const result = await withRepeatableReadTransaction(database, async (client) => {
      const selected = await client.query<{ data: Record<string, unknown> }>(
        "SELECT to_jsonb(v) AS data FROM public.visits v WHERE v.id = $1::uuid FOR UPDATE",
        [params.data.visitId],
      );
      const previous = selected.rows[0]?.data;
      if (!previous) return { kind: "not-found" as const };

      if (account.role === "VENDEDOR") {
        const visibility = await getVendorAgendaVisibility(client, account);
        const assignedToAccount = previous.assigned_to_user_id === account.id ||
          (account.display_name !== null && previous.assigned_to_name === account.display_name);
        const sellerVisit = previous.visit_type === "VENDEDOR" || previous.visit_type === null;
        if (!assignedToAccount || !sellerVisit) return { kind: "forbidden" as const };
        if (String(previous.visit_date) > visibility.max_visible_date) return { kind: "date-not-released" as const };
      }
      if (previous.completed_at !== null) return { kind: "already-completed" as const };

      const updated = await client.query<{ data: Record<string, unknown> }>(
        `UPDATE public.visits AS v
         SET completed_at = now(),
             no_visit_reason = $2,
             no_visit_observation = $3,
             updated_at = now()
         WHERE v.id = $1::uuid
         RETURNING to_jsonb(v) AS data`,
        [params.data.visitId, parsed.data.reason, parsed.data.observation ?? null],
      );
      const next = updated.rows[0]?.data;
      if (!next) throw new Error(`Locked visit disappeared before no-visit update: ${params.data.visitId}`);
      await writeAudit(client, account, "visits", "UPDATE", params.data.visitId, previous, next);
      return { kind: "updated" as const, visit: next };
    });

    if (result.kind === "not-found") return reply.code(404).send({ code: "VISIT_NOT_FOUND", message: "Visita não encontrada." });
    if (result.kind === "already-completed") return reply.code(409).send({ code: "VISIT_ALREADY_COMPLETED", message: "A visita já foi registrada e não pode receber outro resultado." });
    if (result.kind === "forbidden") return reply.code(403).send({ code: "VISIT_UPDATE_FORBIDDEN", message: "A visita não pertence a este vendedor." });
    if (result.kind === "date-not-released") return reply.code(403).send({ code: "VISIT_DATE_NOT_RELEASED", message: "A data da visita ainda não está liberada para este vendedor." });
    return reply.send({ data: result.visit });
  });

  app.get("/api/visits", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE" && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "VISIT_LIST_FORBIDDEN", message: "Perfil sem acesso às visitas." });
    }

    const parsed = visitListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_VISIT_LIST_QUERY",
        message: "Parâmetros inválidos para a consulta de visitas.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }
    if (account.role === "VENDEDOR" && parsed.data.assignedToUserId && parsed.data.assignedToUserId !== account.id) {
      return reply.code(403).send({ code: "VISIT_LIST_ASSIGNEE_FORBIDDEN", message: "Vendedores só podem consultar as próprias visitas." });
    }

    const result = await withReadOnlySnapshot(database, async (client) => {
      const vendorVisibility = account.role === "VENDEDOR"
        ? await getVendorAgendaVisibility(client, account)
        : null;
      return client.query<VisitListResult>(
        `
          WITH matching AS MATERIALIZED (
            SELECT v.id, v.visit_date
            FROM public.visits v
            WHERE v.visit_date >= $1::date
              AND v.visit_date < $2::date
              AND ($12::uuid IS NULL OR v.empresa_id = $12::uuid)
              AND ($3::uuid IS NULL OR v.assigned_to_user_id = $3::uuid)
              AND ($4::text IS NULL OR v.visit_type = $4::text)
              AND ($5::boolean IS NULL OR NOT $5::boolean OR v.completed_at IS NOT NULL)
              AND (NOT $6::boolean OR (v.assigned_to_user_id = $7::uuid OR v.assigned_to_name = $8::text))
              AND (NOT $6::boolean OR v.visit_type = 'VENDEDOR')
              AND (NOT $6::boolean OR ($9::date IS NOT NULL AND v.visit_date <= $9::date))
          ), page_ids AS (
            SELECT id, visit_date
            FROM matching
            ORDER BY visit_date ASC, id ASC
            LIMIT $10 OFFSET $11
          ), page_rows AS (
            SELECT v.id,
                   v.empresa_id AS cliente_id,
                   v.visit_date,
                   v.assigned_to_user_id,
                   v.assigned_to_name,
                   v.visit_type,
                   v.supervisor_reason,
                   v.register_mode,
                   v.visit_time,
                   v.perfil_visita,
                   v.perfil_visita_opcoes,
                   v.route_id,
                   v.completed_at,
                   v.completed_vidas,
                   v.no_visit_reason,
                   v.no_visit_observation,
                   v.instructions,
                   CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(
                     'id', e.id, 'codigo', e.codigo, 'vidas_qtde', e.vidas_qtde,
                     'corte', e.corte, 'venc', e.venc, 'valor', e.valor,
                     'data_da_ultima_visita', e.data_da_ultima_visita,
                     'empresa', e.empresa, 'pessoa', e.pessoa, 'contato', e.contato,
                     'obs_comercial', e.obs_comercial, 'nome_fantasia', e.nome_fantasia,
                     'complemento', e.complemento, 'perfil_visita', e.perfil_visita,
                     'situacao', e.situacao, 'categoria', e.categoria,
                     'regra_visita_observacao', e.regra_visita_observacao,
                     'endereco', e.endereco, 'bairro', e.bairro,
                     'cidade', e.cidade, 'uf', e.uf, 'cep', e.cep
                   ) END AS cliente,
                   CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(
                     'id', e.id, 'empresa', e.empresa, 'nome_fantasia', e.nome_fantasia,
                     'cod_1', e.codigo, 'vidas_qtde', e.vidas_qtde,
                     'corte', e.corte, 'venc', e.venc, 'valor', e.valor,
                     'obs_contrato_1', e.obs_comercial, 'pessoa', e.pessoa,
                     'contato', e.contato, 'instructions', NULL,
                     'endereco', e.endereco, 'complemento', e.complemento,
                     'bairro', e.bairro, 'cidade', e.cidade, 'uf', e.uf, 'cep', e.cep,
                     'situacao', e.situacao, 'categoria', e.categoria,
                     'regra_visita_observacao', e.regra_visita_observacao,
                     'perfil_visita', e.perfil_visita, 'supervisor', NULL
                   ) END AS agenda,
                   stop.id AS route_stop_id,
                   stop.stop_order AS route_stop_order,
                   stop.matching_count AS route_stop_count,
                   COALESCE(supervisors.data, '[]'::jsonb) AS visit_supervisors,
                   supervisor_register.data AS supervisor_register
            FROM page_ids p
            JOIN public.visits v ON v.id = p.id
            LEFT JOIN public.empresas e ON e.id = v.empresa_id
            LEFT JOIN LATERAL (
              SELECT rs.id, rs.stop_order, count(*) OVER()::integer AS matching_count
              FROM public.route_stops rs
              WHERE rs.route_id = v.route_id AND rs.empresa_id = v.empresa_id
              ORDER BY rs.stop_order ASC NULLS LAST, rs.id
              LIMIT 1
            ) stop ON true
            LEFT JOIN LATERAL (
              SELECT jsonb_agg(jsonb_build_object('supervisor_user_id', vs.supervisor_user_id)
                               ORDER BY vs.supervisor_user_id) AS data
              FROM public.visit_supervisors vs
              WHERE vs.visit_id = v.id
            ) supervisors ON true
            LEFT JOIN LATERAL (
              SELECT to_jsonb(register_row) AS data
              FROM public.visit_supervisor_register register_row
              WHERE register_row.visit_id = v.id
            ) supervisor_register ON true
          )
          SELECT (SELECT count(*)::text FROM matching) AS total,
                 COALESCE(
                   (SELECT jsonb_agg(to_jsonb(page_rows) ORDER BY visit_date ASC, id ASC) FROM page_rows),
                   '[]'::jsonb
                 ) AS data
        `,
        [
          parsed.data.startDate,
          parsed.data.endDateExclusive,
          account.role === "VENDEDOR" ? account.id : parsed.data.assignedToUserId ?? null,
          account.role === "VENDEDOR" ? "VENDEDOR" : parsed.data.visitType ?? null,
          parsed.data.completedOnly ?? null,
          account.role === "VENDEDOR",
          account.id,
          account.display_name,
          vendorVisibility?.max_visible_date ?? null,
          parsed.data.pageSize,
          (parsed.data.page - 1) * parsed.data.pageSize,
          parsed.data.empresaId ?? null,
        ],
      );
    });

    const row = result.rows[0];
    if (!row) throw new Error("Visit list query returned no aggregate row");
    const total = Number(row.total);
    if (!Number.isSafeInteger(total)) throw new Error(`Visit count exceeds JavaScript's safe integer range: ${row.total}`);
    const ambiguousStop = (row.data ?? []).find((visit) => Number(visit.route_stop_count ?? 0) > 1);
    if (ambiguousStop) {
      return reply.code(409).send({
        code: "ROUTE_STOP_AMBIGUOUS",
        message: `A visita ${String(ambiguousStop.id)} está vinculada a mais de uma parada na mesma rota. Corrija a duplicidade antes de continuar.`,
      });
    }
    return reply.send({ data: row.data ?? [], total, page: parsed.data.page, pageSize: parsed.data.pageSize });
  });

  app.get("/api/visits/vendor-visibility", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "VENDOR_VISIBILITY_FORBIDDEN", message: "Este recurso é exclusivo para vendedores." });
    }
    return reply.send(await getVendorAgendaVisibility(database, account));
  });

  app.get("/api/visits/month-summary", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE" && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "VISIT_SUMMARY_FORBIDDEN", message: "Perfil sem acesso ao resumo de visitas." });
    }

    const parsed = monthSummaryQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_VISIT_SUMMARY_QUERY",
        message: "Parâmetros inválidos para o resumo mensal de visitas.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }
    if (account.role === "VENDEDOR" && parsed.data.assignedToUserId && parsed.data.assignedToUserId !== account.id) {
      return reply.code(403).send({ code: "VISIT_SUMMARY_ASSIGNEE_FORBIDDEN", message: "Vendedores só podem consultar o próprio resumo." });
    }

    const data = await withReadOnlySnapshot(database, async (client) => {
      const vendorVisibility = account.role === "VENDEDOR"
        ? await getVendorAgendaVisibility(client, account)
        : null;
      const result = await client.query<MonthSummaryRow>(
        `
        SELECT v.visit_date::text AS visit_day,
               count(*)::text AS total_visits,
               count(*) FILTER (WHERE v.completed_at IS NOT NULL)::text AS completed_visits
        FROM public.visits v
        WHERE v.visit_date >= $1::date
          AND v.visit_date < $2::date
          AND ($3::uuid IS NULL OR v.assigned_to_user_id = $3::uuid OR ($6::boolean AND v.assigned_to_name = $7::text))
          AND ($4::text IS NULL OR v.visit_type = $4::text)
          AND ($5::boolean IS NULL OR NOT $5::boolean OR v.completed_at IS NOT NULL)
          AND (NOT $6::boolean OR ($8::date IS NOT NULL AND v.visit_date <= $8::date))
        GROUP BY v.visit_date
        ORDER BY v.visit_date ASC
        `,
        [
          parsed.data.startDate,
          parsed.data.endDateExclusive,
          account.role === "VENDEDOR" ? account.id : parsed.data.assignedToUserId ?? null,
          account.role === "VENDEDOR" ? "VENDEDOR" : parsed.data.visitType ?? null,
          parsed.data.completedOnly ?? null,
          account.role === "VENDEDOR",
          account.role === "VENDEDOR" ? account.display_name : null,
          vendorVisibility?.max_visible_date ?? null,
        ],
      );

      return result.rows.map((row) => {
        const totalVisits = Number(row.total_visits);
        const completedVisits = Number(row.completed_visits);
        if (!Number.isSafeInteger(totalVisits) || !Number.isSafeInteger(completedVisits)) {
          throw new Error(`Visit summary count exceeds JavaScript's safe integer range for ${row.visit_day}`);
        }
        return { visit_day: row.visit_day, total_visits: totalVisits, completed_visits: completedVisits };
      });
    });
    return reply.send({ data });
  });
};
