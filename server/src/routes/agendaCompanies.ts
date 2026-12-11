import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser } from "./auth.js";

const agendaColumnsSchema = z.record(
  z.string(),
  // Every option returned from the database must remain selectable, including select-all.
  z.array(z.string().trim().min(1)),
).superRefine((columns, context) => {
  const supportedColumns = new Set([
    "vendedor", "cod_1", "bairro", "cidade", "uf", "grupo", "perfil_visita",
    "empresa_nome", "situacao", "categoria",
  ]);
  for (const column of Object.keys(columns)) {
    if (!supportedColumns.has(column)) {
      context.addIssue({ code: "custom", path: [column], message: "Unsupported Agenda filter." });
    }
  }
});

const integerFilterSchema = z.string().trim().regex(/^-?\d{1,10}$/).refine((value) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= -2_147_483_648 && parsed <= 2_147_483_647;
});

const pageBodySchema = z.object({
  pageIndex: z.number().int().min(0).max(100_000),
  pageSize: z.number().int().min(1).max(100),
  filters: z.object({
    global: z.string().trim().max(200).optional(),
    columns: agendaColumnsSchema.optional(),
    ranges: z.object({
      vidas_ultima_visita: z.object({
        from: integerFilterSchema.optional(),
        to: integerFilterSchema.optional(),
      }).strict(),
    }).strict().optional(),
  }).strict(),
  companyName: z.string().trim().max(200).optional(),
  companyCode: z.string().trim().max(200).optional(),
  companyAddress: z.string().trim().max(200).optional(),
  supervisorNames: z.array(z.string().trim().min(1)),
  supervisorFlagValues: z.array(z.enum(["CINZA", "VERDE", "AMARELO", "VERMELHO"])).max(4),
  latestVisitBounds: z.object({
    from: z.iso.date().nullable(),
    to: z.iso.date().nullable(),
    invert: z.boolean(),
    active: z.boolean(),
  }).strict(),
}).strict();
const filterOptionsBodySchema = z.object({
  columns: z.array(z.enum([
    "supervisor", "vendedor", "codigo", "empresa", "grupo", "perfil_visita", "bairro", "cidade", "uf",
  ])).min(1).max(9),
}).strict().superRefine(({ columns }, context) => {
  if (new Set(columns).size !== columns.length) {
    context.addIssue({ code: "custom", path: ["columns"], message: "Filter option columns must be unique." });
  }
});

type AgendaPageResult = {
  total_count: string;
  rows: Record<string, unknown>[];
};

export const registerAgendaCompanyRoutes = (app: FastifyInstance, database: Pool) => {
  app.post("/api/agenda/companies/filter-options", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({
        code: "AGENDA_FILTER_OPTIONS_FORBIDDEN",
        message: "Apenas supervisores e assistentes podem consultar os filtros da Agenda.",
      });
    }

    const parsed = filterOptionsBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_AGENDA_FILTER_OPTIONS_REQUEST",
        message: "As colunas solicitadas para os filtros da Agenda são inválidas.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const result = await database.query<{ data: Record<string, string[]> }>(
      `
        WITH requested AS MATERIALIZED (
          SELECT unnest($1::text[]) AS column_key
        ), raw_values AS MATERIALIZED (
          SELECT field.column_key, field.column_value
          FROM public.empresas e
          CROSS JOIN LATERAL (VALUES
            ('vendedor', e.vendedor),
            ('codigo', e.codigo),
            ('empresa', e.empresa),
            ('grupo', e.grupo),
            ('perfil_visita', e.perfil_visita),
            ('bairro', e.bairro),
            ('cidade', e.cidade),
            ('uf', e.uf)
          ) AS field(column_key, column_value)
          WHERE field.column_key = ANY($1::text[])
            AND NULLIF(btrim(field.column_value), '') IS NOT NULL

          UNION ALL

          SELECT 'supervisor', p.display_name
          FROM public.profiles p
          WHERE 'supervisor' = ANY($1::text[])
            AND p.role IN ('SUPERVISOR', 'ADMIN')
            AND p.is_inactive IS NOT TRUE
            AND NULLIF(btrim(p.display_name), '') IS NOT NULL
        ), aggregated AS (
          SELECT column_key,
                 jsonb_agg(column_value ORDER BY column_value) AS options
          FROM (SELECT DISTINCT column_key, column_value FROM raw_values) distinct_values
          GROUP BY column_key
        )
        SELECT COALESCE(
                 jsonb_object_agg(requested.column_key, COALESCE(aggregated.options, '[]'::jsonb)),
                 '{}'::jsonb
               ) AS data
        FROM requested
        LEFT JOIN aggregated USING (column_key)
      `,
      [parsed.data.columns],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Agenda filter options query returned no aggregate row");
    return reply.send({ data: row.data });
  });

  app.post("/api/agenda/companies/page", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({
        code: "AGENDA_COMPANY_PAGE_FORBIDDEN",
        message: "Apenas supervisores e assistentes podem consultar a página da Agenda.",
      });
    }

    const parsed = pageBodySchema.safeParse(request.body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(({ path, code, message }) => ({ path, code, message }));
      const fields = [...new Set(issues.map(({ path }) => path.join(".")))];
      return reply.code(400).send({
        code: "INVALID_AGENDA_COMPANY_PAGE_REQUEST",
        message: `Os filtros ou a paginação da Agenda são inválidos. Verifique: ${fields.join(", ")}.`,
        details: { issues },
      });
    }

    const {
      pageIndex,
      pageSize,
      filters,
      companyName,
      companyCode,
      companyAddress,
      supervisorNames,
      supervisorFlagValues,
      latestVisitBounds,
    } = parsed.data;
    const offset = pageIndex * pageSize;
    const columns = filters.columns ?? {};
    const range = filters.ranges?.vidas_ultima_visita;
    const vidasFrom = range?.from === undefined ? null : Number(range.from);
    const vidasTo = range?.to === undefined ? null : Number(range.to);

    const result = await database.query<AgendaPageResult>(
      `
        WITH filter_values AS MATERIALIZED (
          SELECT
            COALESCE($3::jsonb->>'global', '') AS global_term,
            COALESCE($3::jsonb->'columns'->'vendedor', '[]'::jsonb) AS vendedor,
            COALESCE($3::jsonb->'columns'->'cod_1', '[]'::jsonb) AS codigo,
            COALESCE($3::jsonb->'columns'->'bairro', '[]'::jsonb) AS bairro,
            COALESCE($3::jsonb->'columns'->'cidade', '[]'::jsonb) AS cidade,
            COALESCE($3::jsonb->'columns'->'uf', '[]'::jsonb) AS uf,
            COALESCE($3::jsonb->'columns'->'grupo', '[]'::jsonb) AS grupo,
            COALESCE($3::jsonb->'columns'->'perfil_visita', '[]'::jsonb) AS perfil_visita,
            COALESCE($3::jsonb->'columns'->'empresa_nome', '[]'::jsonb) AS empresa_nome,
            COALESCE($3::jsonb->'columns'->'situacao', '[]'::jsonb) AS situacao,
            COALESCE($3::jsonb->'columns'->'categoria', '[]'::jsonb) AS categoria
        ), matching AS MATERIALIZED (
          SELECT
            e.id,
            e.data_da_ultima_visita,
            e.visit_completed_vidas,
            e.codigo AS cod_1,
            e.empresa,
            e.cep,
            e.pessoa,
            e.contato,
            e.instructions,
            e.perfil_visita,
            e.corte,
            e.venc,
            e.valor,
            e.reajuste_pct,
            e.vidas_qtde,
            e.endereco,
            e.complemento,
            e.bairro,
            e.cidade,
            e.uf,
            e.supervisor,
            e.vendedor,
            e.nome_fantasia,
            e.grupo,
            e.obs_comercial,
            e.situacao,
            e.categoria,
            e.obs AS obs_contrato_1,
            e.regra_visita_observacao,
            e.visit_generated_at,
            e.created_at,
            supervisor_latest.visit_date AS latest_supervisor_visit_date,
            EXISTS (
              SELECT 1
              FROM public.visits v
              WHERE v.empresa_id = e.id
                AND v.route_id IS NOT NULL
                AND v.completed_at IS NULL
                AND v.visit_date >= (now() AT TIME ZONE 'America/Fortaleza')::date
            ) AS has_upcoming_route
          FROM public.empresas e
          CROSS JOIN filter_values f
          LEFT JOIN LATERAL (
            SELECT v.visit_date::date AS visit_date
            FROM public.visits v
            WHERE cardinality($14::text[]) > 0
              AND v.empresa_id = e.id
              AND v.visit_type = 'SUPERVISOR_RELACIONAMENTO'
              AND v.completed_at IS NOT NULL
              AND v.visit_date IS NOT NULL
              AND (
                $15::text NOT IN ('SUPERVISOR', 'ADMIN')
                OR v.assigned_to_user_id = $16::uuid
                OR EXISTS (
                  SELECT 1
                  FROM public.visit_supervisors vs
                  WHERE vs.visit_id = v.id
                    AND vs.supervisor_user_id = $16::uuid
                )
              )
            ORDER BY v.completed_at DESC, v.visit_date DESC, v.id DESC
            LIMIT 1
          ) supervisor_latest ON true
          WHERE (
              NULLIF(btrim(f.global_term), '') IS NULL
              OR e.empresa ILIKE '%' || f.global_term || '%'
              OR e.cidade ILIKE '%' || f.global_term || '%'
              OR e.uf ILIKE '%' || f.global_term || '%'
              OR e.vendedor ILIKE '%' || f.global_term || '%'
              OR e.supervisor ILIKE '%' || f.global_term || '%'
              OR e.situacao ILIKE '%' || f.global_term || '%'
              OR e.categoria ILIKE '%' || f.global_term || '%'
              OR e.grupo ILIKE '%' || f.global_term || '%'
              OR e.perfil_visita ILIKE '%' || f.global_term || '%'
              OR e.endereco ILIKE '%' || f.global_term || '%'
              OR e.bairro ILIKE '%' || f.global_term || '%'
            )
            AND (
              $4::text IS NULL
              OR e.empresa ILIKE '%' || $4 || '%'
              OR (($7::boolean OR cardinality($10::text[]) > 0 OR $12::text IS NOT NULL OR $13::text IS NOT NULL)
                  AND e.nome_fantasia ILIKE '%' || $4 || '%')
            )
            AND ($12::text IS NULL OR e.codigo = $12)
            AND ($13::text IS NULL OR e.endereco ILIKE '%' || $13 || '%')
            AND (jsonb_array_length(f.vendedor) = 0 OR e.vendedor = ANY(ARRAY(SELECT jsonb_array_elements_text(f.vendedor))))
            AND (jsonb_array_length(f.codigo) = 0 OR e.codigo = ANY(ARRAY(SELECT jsonb_array_elements_text(f.codigo))))
            AND (jsonb_array_length(f.bairro) = 0 OR e.bairro = ANY(ARRAY(SELECT jsonb_array_elements_text(f.bairro))))
            AND (jsonb_array_length(f.cidade) = 0 OR e.cidade = ANY(ARRAY(SELECT jsonb_array_elements_text(f.cidade))))
            AND (jsonb_array_length(f.uf) = 0 OR e.uf = ANY(ARRAY(SELECT jsonb_array_elements_text(f.uf))))
            AND (jsonb_array_length(f.grupo) = 0 OR e.grupo = ANY(ARRAY(SELECT jsonb_array_elements_text(f.grupo))))
            AND (
              jsonb_array_length(f.perfil_visita) = 0
              OR EXISTS (
                SELECT 1
                FROM jsonb_array_elements_text(f.perfil_visita) AS option(value)
                WHERE (upper(btrim(option.value)) = 'ALMOCO' AND e.perfil_visita ILIKE '%ALMO%')
                   OR (upper(btrim(option.value)) = 'JANTAR' AND e.perfil_visita ILIKE '%JANTAR%')
                   OR (upper(btrim(option.value)) = 'HORARIO COMERCIAL' AND e.perfil_visita ILIKE '%COMERCIAL%')
                   OR (upper(btrim(option.value)) = 'HORARIO CUSTOMIZADO' AND e.perfil_visita ILIKE '%CUSTOMIZADO%')
                   OR (upper(btrim(option.value)) NOT IN ('ALMOCO', 'JANTAR', 'HORARIO COMERCIAL', 'HORARIO CUSTOMIZADO')
                       AND e.perfil_visita = option.value)
              )
            )
            AND (jsonb_array_length(f.empresa_nome) = 0 OR e.empresa = ANY(ARRAY(SELECT jsonb_array_elements_text(f.empresa_nome))))
            AND (
              (jsonb_array_length(f.situacao) = 0 AND e.situacao IN ('Ativo', 'ATIVO'))
              OR (jsonb_array_length(f.situacao) > 0 AND e.situacao = ANY(ARRAY(SELECT jsonb_array_elements_text(f.situacao))))
            )
            AND (
              jsonb_array_length(f.categoria) = 0
              OR (
                'SEM CATEGORIA' = ANY(ARRAY(SELECT jsonb_array_elements_text(f.categoria)))
                AND (
                  e.categoria IS NULL
                  OR btrim(e.categoria) = ''
                  OR e.categoria = ANY(ARRAY(
                    SELECT option.value
                    FROM jsonb_array_elements_text(f.categoria) AS option(value)
                    WHERE option.value <> 'SEM CATEGORIA'
                  ))
                )
              )
              OR (
                NOT ('SEM CATEGORIA' = ANY(ARRAY(SELECT jsonb_array_elements_text(f.categoria))))
                AND e.categoria = ANY(ARRAY(SELECT jsonb_array_elements_text(f.categoria)))
              )
            )
            AND ($5::integer IS NULL OR e.visit_completed_vidas >= $5)
            AND ($6::integer IS NULL OR e.visit_completed_vidas <= $6)
            AND (
              cardinality($14::text[]) = 0
              OR CASE
                WHEN supervisor_latest.visit_date IS NULL THEN 'CINZA'
                WHEN (now() AT TIME ZONE 'America/Fortaleza')::date - supervisor_latest.visit_date <= 90 THEN 'VERDE'
                WHEN (now() AT TIME ZONE 'America/Fortaleza')::date - supervisor_latest.visit_date <= 180 THEN 'AMARELO'
                ELSE 'VERMELHO'
              END = ANY($14::text[])
            )
            AND (
              NOT $7::boolean
              OR EXISTS (
                SELECT 1
                FROM LATERAL (
                  SELECT v.visit_date::date AS latest_visit_date
                  FROM public.visits v
                  WHERE v.empresa_id = e.id
                    AND v.completed_at IS NOT NULL
                    AND v.visit_date IS NOT NULL
                    AND v.visit_type = 'VENDEDOR'
                  ORDER BY v.completed_at DESC, v.visit_date DESC
                  LIMIT 1
                ) latest
                WHERE (
                  ($9::boolean AND (
                    ($8::date IS NOT NULL AND latest.latest_visit_date < $8::date)
                    OR ($11::date IS NOT NULL AND latest.latest_visit_date > $11::date)
                  ))
                  OR (NOT $9::boolean
                      AND ($8::date IS NULL OR latest.latest_visit_date >= $8::date)
                      AND ($11::date IS NULL OR latest.latest_visit_date <= $11::date))
                )
              )
            )
            AND (
              cardinality($10::text[]) = 0
              OR EXISTS (
                SELECT 1
                FROM public.visits assigned_visit
                WHERE assigned_visit.empresa_id = e.id
                  AND assigned_visit.assigned_to_user_id IN (
                    SELECT supervisor.user_id
                    FROM public.profiles supervisor
                    WHERE supervisor.role IN ('SUPERVISOR', 'ADMIN')
                      AND supervisor.is_inactive IS NOT TRUE
                      AND upper(regexp_replace(btrim(supervisor.display_name), '[[:space:]]+', ' ', 'g')) = ANY($10::text[])
                    UNION
                    SELECT vendor.user_id
                    FROM public.profiles vendor
                    WHERE vendor.role = 'VENDEDOR'
                      AND vendor.supervisor_id IN (
                        SELECT supervisor.id
                        FROM public.profiles supervisor
                        WHERE supervisor.role IN ('SUPERVISOR', 'ADMIN')
                          AND supervisor.is_inactive IS NOT TRUE
                          AND upper(regexp_replace(btrim(supervisor.display_name), '[[:space:]]+', ' ', 'g')) = ANY($10::text[])
                        UNION
                        SELECT supervisor.user_id
                        FROM public.profiles supervisor
                        WHERE supervisor.role IN ('SUPERVISOR', 'ADMIN')
                          AND supervisor.is_inactive IS NOT TRUE
                          AND upper(regexp_replace(btrim(supervisor.display_name), '[[:space:]]+', ' ', 'g')) = ANY($10::text[])
                      )
                  )
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM public.queue_release_controls q
              WHERE q.empresa_id = e.id
                AND (
                  (q.state = 'BLOCKED_MANUAL'
                   AND (q.manual_block_until IS NULL OR q.manual_block_until > now()))
                  OR (q.state <> 'RELEASED_MANUAL'
                      AND (q.eligible_at > now()
                           OR (q.eligible_at <= now()
                               AND q.eligible_at >= TIMESTAMPTZ '2026-06-02 00:00:00-03')))
                )
            )
        ), page_rows AS MATERIALIZED (
          SELECT *
          FROM matching
          ORDER BY has_upcoming_route DESC,
                   (data_da_ultima_visita IS NULL) DESC,
                   data_da_ultima_visita ASC NULLS LAST,
                   id ASC
          LIMIT $1 OFFSET $2
        )
        SELECT (SELECT count(*)::text FROM matching) AS total_count,
               COALESCE(
                 (SELECT jsonb_agg(to_jsonb(page_rows) ORDER BY has_upcoming_route DESC,
                                      (data_da_ultima_visita IS NULL) DESC,
                                      data_da_ultima_visita ASC NULLS LAST,
                                      id ASC)
                  FROM page_rows),
                 '[]'::jsonb
               ) AS rows
      `,
      [
        pageSize,
        offset,
        JSON.stringify({ ...filters, columns }),
        companyName || null,
        vidasFrom,
        vidasTo,
        latestVisitBounds.active,
        latestVisitBounds.from,
        latestVisitBounds.invert,
        supervisorNames,
        latestVisitBounds.to,
        companyCode || null,
        companyAddress || null,
        supervisorFlagValues,
        account.role,
        account.id,
      ],
    );

    const row = result.rows[0];
    if (!row) throw new Error("Agenda company page query returned no aggregate row");
    const total = Number(row.total_count);
    if (!Number.isSafeInteger(total)) {
      throw new Error(`Agenda company count exceeds JavaScript's safe integer range: ${row.total_count}`);
    }
    return reply.send({ data: row.rows, total, pageIndex, pageSize });
  });
};
