import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser } from "./auth.js";

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(200).default(""),
  searchMode: z.enum(["codigo", "empresa", "geral"]).default("codigo"),
  situacao: z.enum(["Ativo", "Suspenso/Inadimplente", "Cancelado"]).optional(),
}).strict();
const routeOptionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(200).default(""),
}).strict();
const agendaPreviewBodySchema = z.object({
  empresa_ids: z.array(z.string().uuid()).min(1).max(5_000),
}).strict();
const empresaIdParamsSchema = z.object({ id: z.uuid() }).strict();
const empresaLookupQuerySchema = z.object({
  by: z.enum(["codigo", "cnpj", "endereco"]),
  value: z.string().trim().min(1).max(300),
  excludeId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
}).strict();

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

type EmpresaListItem = {
  id: string;
  codigo: string | null;
  empresa: string | null;
  pessoa: string | null;
  contato: string | null;
  grupo: string | null;
  perfil_visita: string | null;
  situacao: string | null;
  cep: string | null;
  cidade: string | null;
  uf: string | null;
  created_at: string | null;
};

type ListResult = {
  total: string;
  data: EmpresaListItem[] | null;
};

type RouteOptionItem = Pick<
  EmpresaLookupFields,
  | "id" | "codigo" | "empresa" | "nome_fantasia" | "vendedor" | "supervisor" | "situacao"
  | "categoria" | "perfil_visita" | "instructions" | "data_da_ultima_visita" | "visit_completed_vidas"
  | "grupo" | "obs_comercial" | "regra_visita_observacao" | "endereco" | "complemento" | "bairro"
  | "cidade" | "uf" | "latitude" | "longitude"
>;

type EmpresaLookupFields = {
  id: string;
  codigo: string | null;
  empresa: string | null;
  nome_fantasia: string | null;
  vendedor: string | null;
  supervisor: string | null;
  situacao: string | null;
  categoria: string | null;
  perfil_visita: string | null;
  instructions: string | null;
  data_da_ultima_visita: string | null;
  visit_completed_vidas: number | null;
  grupo: string | null;
  obs_comercial: string | null;
  regra_visita_observacao: string | null;
  endereco: string | null;
  complemento: string | null;
  bairro: string | null;
  cidade: string | null;
  uf: string | null;
  latitude: number | null;
  longitude: number | null;
};

type RouteOptionsResult = {
  total: string;
  data: RouteOptionItem[] | null;
};

export const registerEmpresaRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/empresas/search", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "EMPRESA_SEARCH_FORBIDDEN", message: "Apenas supervisores e assistentes podem buscar empresas." });
    }
    const parsed = empresaLookupQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ code: "INVALID_EMPRESA_SEARCH", message: "Os parâmetros de busca da empresa são inválidos." });
    }

    const { by, value, excludeId, limit } = parsed.data;
    const values: unknown[] = [];
    const conditions: string[] = [];
    if (by === "codigo") {
      values.push(value);
      conditions.push(`e.codigo = $${values.length}`);
    } else if (by === "cnpj") {
      const digits = value.replace(/\D/g, "");
      const formatted = digits.length === 14
        ? `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`
        : value;
      const candidates = [...new Set([value, formatted, digits].filter(Boolean))];
      values.push(candidates);
      conditions.push(`e.cnpj = ANY($${values.length}::text[])`);
    } else {
      values.push(value);
      conditions.push(`e.endereco ILIKE $${values.length}`);
    }
    if (excludeId) {
      values.push(excludeId);
      conditions.push(`e.id <> $${values.length}::uuid`);
    }
    values.push(limit + 1);

    const result = await database.query<Record<string, unknown>>(
      `SELECT e.id, e.codigo, e.corte, e.venc, e.valor, e.reajuste_pct, e.competencia,
              e.vidas_qtde, e.data_da_ultima_visita, e.cep, e.cnpj, e.empresa, e.pessoa,
              e.contato, e.grupo, e.obs_comercial, e.obs, e.regra_visita_observacao,
              e.nome_fantasia, e.complemento, e.perfil_visita, e.situacao, e.categoria,
              e.endereco, e.bairro, e.cidade, e.uf, e.latitude, e.longitude,
              e.geocode_source, e.geocode_updated_at, e.created_at
       FROM public.empresas e
       WHERE e.deleted_at IS NULL AND ${conditions.join(" AND ")}
       ORDER BY e.created_at DESC NULLS LAST, e.id
       LIMIT $${values.length}`,
      values,
    );
    if (result.rows.length > limit) {
      return reply.code(413).send({
        code: "EMPRESA_SEARCH_LIMIT_EXCEEDED",
        message: `A busca retornou mais de ${limit} empresas. Refine os critérios para ver resultados completos.`,
      });
    }
    return reply.send({ data: result.rows });
  });

  app.get("/api/empresas/:id", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const parsed = empresaIdParamsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_EMPRESA_ID", message: "Identificador da empresa inválido." });
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE" && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "ROLE_NOT_ALLOWED", message: "Perfil sem acesso à empresa." });
    }
    const result = await database.query<Record<string, unknown>>(
      `SELECT e.id, e.codigo, e.corte, e.venc, e.valor, e.reajuste_pct, e.competencia,
              e.vidas_qtde, e.data_da_ultima_visita, e.cep, e.cnpj, e.empresa, e.pessoa,
              e.contato, e.grupo, e.obs_comercial, e.obs, e.regra_visita_observacao,
              e.nome_fantasia, e.complemento, e.perfil_visita, e.situacao, e.categoria,
              e.endereco, e.bairro, e.cidade, e.uf, e.latitude, e.longitude,
              e.geocode_source, e.geocode_updated_at, e.created_at
       FROM public.empresas e
       WHERE e.id = $1::uuid
         AND e.deleted_at IS NULL
         AND ($2::text <> 'VENDEDOR' OR EXISTS (
           SELECT 1 FROM public.visits v
           WHERE v.empresa_id = e.id
             AND (v.assigned_to_user_id = $3::uuid OR v.assigned_to_name = $4::text)
         ))`,
      [parsed.data.id, account.role, account.id, account.display_name],
    );
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ code: "EMPRESA_NOT_FOUND", message: "Empresa não encontrada." });
    return reply.send({ data: row });
  });

  app.get("/api/empresas/:id/history", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "EMPRESA_HISTORY_FORBIDDEN", message: "Apenas supervisores e assistentes podem consultar o histórico da empresa." });
    }
    const parsed = empresaIdParamsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_EMPRESA_ID", message: "Identificador da empresa inválido." });
    const result = await database.query<{ history: unknown[] }>(
      `SELECT coalesce(jsonb_agg(jsonb_build_object(
                'id', v.id,
                'visit_date', v.visit_date,
                'assigned_to_name', v.assigned_to_name,
                'assigned_to_user_id', v.assigned_to_user_id,
                'perfil_visita', v.perfil_visita,
                'perfil_visita_opcoes', v.perfil_visita_opcoes,
                'completed_at', v.completed_at,
                'completed_vidas', v.completed_vidas,
                'situacao', e.situacao,
                'supervisor', e.supervisor
              ) ORDER BY v.visit_date DESC, v.id DESC) FILTER (WHERE v.id IS NOT NULL), '[]'::jsonb) AS history
       FROM public.empresas e
       LEFT JOIN public.visits v ON v.empresa_id = e.id
       WHERE e.id = $1::uuid
       GROUP BY e.id, e.situacao, e.supervisor`,
      [parsed.data.id],
    );
    if (result.rowCount !== 1) return reply.code(404).send({ code: "EMPRESA_NOT_FOUND", message: "Empresa não encontrada." });
    const row = result.rows[0];
    if (!row) throw new Error(`History query returned no row for company ${parsed.data.id}`);
    return reply.send({ history: row.history });
  });

  app.post("/api/agenda/empresas/preview", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "AGENDA_PREVIEW_FORBIDDEN", message: "Apenas supervisores e assistentes podem consultar empresas selecionadas da Agenda." });
    }

    const parsed = agendaPreviewBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_AGENDA_PREVIEW_REQUEST",
        message: "A lista de empresas selecionadas para a Agenda é inválida.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const empresaIds = parsed.data.empresa_ids;
    if (new Set(empresaIds).size !== empresaIds.length) {
      return reply.code(400).send({
        code: "DUPLICATE_AGENDA_PREVIEW_IDS",
        message: "A lista de empresas selecionadas contém IDs duplicados.",
      });
    }

    const result = await database.query<{
      id: string;
      perfil_visita: string | null;
      instructions: string | null;
      cod_1: string | null;
      empresa: string | null;
      nome_fantasia: string | null;
      situacao: string | null;
    }>(
      `
        SELECT e.id,
               e.perfil_visita,
               e.instructions,
               e.codigo AS cod_1,
               e.empresa,
               e.nome_fantasia,
               e.situacao
        FROM public.empresas e
        WHERE e.id = ANY($1::uuid[])
          AND e.deleted_at IS NULL
        ORDER BY array_position($1::uuid[], e.id)
      `,
      [empresaIds],
    );

    const foundIds = new Set(result.rows.map((row) => row.id));
    const missingIds = empresaIds.filter((id) => !foundIds.has(id));
    if (missingIds.length > 0) {
      return reply.code(409).send({
        code: "AGENDA_PREVIEW_COMPANIES_CHANGED",
        message: "Uma ou mais empresas selecionadas foram removidas ou não estão disponíveis. Atualize a Agenda antes de continuar.",
        details: { missing_empresa_ids: missingIds },
      });
    }

    return reply.send({ data: result.rows });
  });

  app.get("/api/empresas/route-options", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "ROUTE_OPTIONS_FORBIDDEN", message: "Apenas supervisores e assistentes podem consultar empresas para a Agenda." });
    }

    const parsed = routeOptionsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_ROUTE_OPTIONS_QUERY",
        message: "Parâmetros inválidos para a busca de empresas da Agenda.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const { page, pageSize } = parsed.data;
    const search = escapeLike(parsed.data.search);
    const pattern = search ? `%${search}%` : null;
    const offset = (page - 1) * pageSize;
    const result = await database.query<RouteOptionsResult>(
      `
        WITH eligible AS MATERIALIZED (
          SELECT e.id,
                 e.codigo,
                 e.empresa,
                 e.nome_fantasia,
                 e.vendedor,
                 e.supervisor,
                 e.situacao,
                 e.categoria,
                 e.perfil_visita,
                 e.instructions,
                 e.data_da_ultima_visita,
                 e.visit_completed_vidas,
                 e.grupo,
                 e.obs_comercial,
                 e.regra_visita_observacao,
                 e.endereco,
                 e.complemento,
                 e.bairro,
                 e.cidade,
                 e.uf,
                 e.latitude,
                 e.longitude
          FROM public.empresas e
          WHERE ($1::text IS NULL OR
                 e.codigo ILIKE $1 ESCAPE E'\\\\'
                 OR e.empresa ILIKE $1 ESCAPE E'\\\\'
                 OR e.nome_fantasia ILIKE $1 ESCAPE E'\\\\'
                 OR e.cidade ILIKE $1 ESCAPE E'\\\\')
            AND e.situacao = 'Ativo'
            AND e.deleted_at IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM public.queue_release_controls q
              WHERE q.empresa_id = e.id
                AND NOT (
                  q.state = 'RELEASED_MANUAL'
                  OR (
                    (q.state <> 'BLOCKED_MANUAL'
                     OR (q.manual_block_until IS NOT NULL AND q.manual_block_until <= now()))
                    AND q.eligible_at <= now()
                    AND q.eligible_at < TIMESTAMPTZ '2026-06-02 00:00:00-03'
                  )
                )
            )
        ), page_rows AS (
          SELECT * FROM eligible
          ORDER BY empresa ASC NULLS LAST, id ASC
          LIMIT $2 OFFSET $3
        )
        SELECT (SELECT count(*)::text FROM eligible) AS total,
               COALESCE(
                 (SELECT jsonb_agg(to_jsonb(page_rows) ORDER BY empresa ASC NULLS LAST, id ASC) FROM page_rows),
                 '[]'::jsonb
               ) AS data
      `,
      [pattern, pageSize, offset],
    );

    const row = result.rows[0];
    if (!row) throw new Error("Agenda company options query returned no aggregate row");
    const total = Number(row.total);
    if (!Number.isSafeInteger(total)) {
      throw new Error(`Agenda company option count exceeds JavaScript's safe integer range: ${row.total}`);
    }
    return reply.send({ data: row.data ?? [], total, page, pageSize });
  });

  app.get("/api/empresas", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;

    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE" && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "ROLE_NOT_ALLOWED", message: "Perfil sem acesso à listagem de empresas." });
    }

    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_EMPRESAS_QUERY",
        message: "Parâmetros inválidos para a listagem de empresas.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const { page, pageSize, searchMode, situacao } = parsed.data;
    const search = escapeLike(parsed.data.search);
    const searchPattern = search ? `%${search}%` : null;
    const offset = (page - 1) * pageSize;

    const result = await database.query<ListResult>(
      `
        WITH filtered AS MATERIALIZED (
          SELECT e.id,
                 e.codigo,
                 e.empresa,
                 e.pessoa,
                 e.contato,
                 e.grupo,
                 e.perfil_visita,
                 e.situacao,
                 e.cep,
                 e.cidade,
                 e.uf,
                 e.created_at
          FROM empresas e
          WHERE e.deleted_at IS NULL
            AND ($1::text IS NULL OR e.situacao = $1)
            AND (
              $2::text IS NULL
              OR CASE $3::text
                WHEN 'codigo' THEN e.codigo = $2
                WHEN 'empresa' THEN e.empresa ILIKE $4 ESCAPE E'\\\\'
                WHEN 'geral' THEN
                  e.codigo ILIKE $4 ESCAPE E'\\\\'
                  OR e.cep ILIKE $4 ESCAPE E'\\\\'
                  OR e.empresa ILIKE $4 ESCAPE E'\\\\'
                  OR e.nome_fantasia ILIKE $4 ESCAPE E'\\\\'
                  OR e.pessoa ILIKE $4 ESCAPE E'\\\\'
                  OR e.contato ILIKE $4 ESCAPE E'\\\\'
                  OR e.grupo ILIKE $4 ESCAPE E'\\\\'
                  OR e.obs_comercial ILIKE $4 ESCAPE E'\\\\'
                  OR e.obs ILIKE $4 ESCAPE E'\\\\'
                  OR e.situacao ILIKE $4 ESCAPE E'\\\\'
                  OR e.cidade ILIKE $4 ESCAPE E'\\\\'
                  OR e.uf ILIKE $4 ESCAPE E'\\\\'
                  OR e.bairro ILIKE $4 ESCAPE E'\\\\'
                ELSE false
              END
            )
            AND (
              $5::text <> 'VENDEDOR'
              OR EXISTS (
                SELECT 1
                FROM visits v
                WHERE v.empresa_id = e.id
                  AND (
                    v.assigned_to_user_id = $6::uuid
                    OR v.assigned_to_name = $7::text
                  )
              )
            )
        ),
        page_rows AS (
          SELECT *
          FROM filtered
          ORDER BY empresa ASC NULLS LAST, id ASC
          LIMIT $8 OFFSET $9
        )
        SELECT (SELECT count(*)::text FROM filtered) AS total,
               COALESCE(
                 (SELECT jsonb_agg(to_jsonb(page_rows) ORDER BY empresa ASC NULLS LAST, id ASC) FROM page_rows),
                 '[]'::jsonb
               ) AS data
      `,
      [situacao ?? null, search || null, searchMode, searchPattern, account.role, account.id, account.display_name, pageSize, offset],
    );

    const row = result.rows[0];
    if (!row) {
      throw new Error("Empresa listing query returned no aggregate row");
    }

    const total = Number(row.total);
    if (!Number.isSafeInteger(total)) {
      throw new Error(`Empresa count exceeds JavaScript's safe integer range: ${row.total}`);
    }

    return reply.send({ data: row.data ?? [], total, page, pageSize });
  });
};
