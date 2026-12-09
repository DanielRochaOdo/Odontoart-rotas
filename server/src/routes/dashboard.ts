import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, QueryResultRow } from "pg";
import { z } from "zod";
import { withReadOnlySnapshot } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const dateRangeSchema = z.object({
  from: z.iso.date(),
  toExclusive: z.iso.date(),
}).strict().superRefine((value, context) => {
  if (value.toExclusive <= value.from) {
    context.addIssue({ code: "custom", path: ["toExclusive"], message: "End date must be after start date." });
  }
});
const dashboardVisitsQuerySchema = z.object({
  from: z.iso.date(),
  toExclusive: z.iso.date().optional(),
  vendorUserId: z.string().uuid().optional(),
  visitType: z.enum(["VENDEDOR", "SUPERVISOR_RELACIONAMENTO"]).optional(),
  pendingOnly: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  limit: z.coerce.number().int().min(1).max(1_000).optional(),
  order: z.enum(["asc", "desc"]).default("asc"),
}).strict().superRefine((value, context) => {
  if (value.toExclusive && value.toExclusive <= value.from) {
    context.addIssue({ code: "custom", path: ["toExclusive"], message: "End date must be after start date." });
  }
});

const scheduledCountsQuerySchema = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  supervisorProfileId: z.string().uuid().optional(),
  vendorUserId: z.string().uuid().optional(),
}).strict().superRefine((value, context) => {
  if (value.to < value.from) {
    context.addIssue({ code: "custom", path: ["to"], message: "End date must not precede start date." });
  }
});
const companyLookupBodySchema = z.object({
  companyIds: z.array(z.string().uuid()).max(500),
}).strict();

const readDashboardAccount = async (request: FastifyRequest, reply: FastifyReply, database: Pool) => {
  const account = await requireAuthenticatedUser(request, reply, database);
  if (!account) return null;
  if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE" && account.role !== "VENDEDOR") {
    reply.code(403).send({ code: "DASHBOARD_FORBIDDEN", message: "Perfil sem acesso ao painel." });
    return null;
  }
  return account;
};

const readData = async <T extends QueryResultRow>(database: Pool, sql: string, values: unknown[] = []) =>
  withReadOnlySnapshot(database, async (client) => (await client.query<T>(sql, values)).rows);

const parseDateRange = (request: FastifyRequest, reply: FastifyReply) => {
  const result = dateRangeSchema.safeParse(request.query);
  if (!result.success) {
    reply.code(400).send({
      code: "INVALID_DASHBOARD_QUERY",
      message: "Informe um intervalo de datas válido para o painel.",
      issues: result.error.issues.map(({ path, code }) => ({ path, code })),
    });
    return null;
  }
  return result.data;
};

const readDataResponse = (reply: FastifyReply, data: unknown[]) => reply.send({ data });

export const registerDashboardRoutes = (app: FastifyInstance, database: Pool) => {
  app.post("/api/dashboard/companies/lookup", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await readDashboardAccount(request, reply, database);
    if (!account) return;
    const parsed = companyLookupBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_DASHBOARD_COMPANY_LOOKUP",
        message: "A lista de empresas para o painel é inválida.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }
    if (new Set(parsed.data.companyIds).size !== parsed.data.companyIds.length) {
      return reply.code(400).send({
        code: "DUPLICATE_DASHBOARD_COMPANY_IDS",
        message: "A lista de empresas contém IDs duplicados.",
      });
    }

    const data = await readData(database, `
      SELECT e.id, e.empresa, e.nome_fantasia, e.situacao
      FROM public.empresas e
      WHERE e.deleted_at IS NULL AND e.id = ANY($1::uuid[])
        AND (
          $2::text <> 'VENDEDOR'
          OR EXISTS (
            SELECT 1
            FROM public.visits v
            WHERE v.empresa_id = e.id AND v.deleted_at IS NULL
              AND (v.assigned_to_user_id = $3::uuid OR v.assigned_to_name = $4::text)
          )
        )
      ORDER BY array_position($1::uuid[], e.id)
    `, [parsed.data.companyIds, account.role, account.id, account.display_name]);
    const foundIds = new Set(data.map((row) => String(row.id)));
    const missingIds = parsed.data.companyIds.filter((id) => !foundIds.has(id));
    return reply.send({ data, missingIds });
  });

  app.get("/api/dashboard/scheduled-counts", async (request, reply) => {
    const account = await readDashboardAccount(request, reply, database);
    if (!account) return;
    const parsed = scheduledCountsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_SCHEDULED_COUNTS_QUERY",
        message: "Informe um periodo valido para consultar as visitas.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const result = await withReadOnlySnapshot(database, async (client) => {
      let vendorUserId = account.role === "VENDEDOR" ? account.id : parsed.data.vendorUserId ?? null;
      let vendorName = account.role === "VENDEDOR" ? account.display_name : null;
      const supervisorProfileId = account.role === "VENDEDOR" ? null : parsed.data.supervisorProfileId ?? null;

      if (supervisorProfileId) {
        const supervisor = await client.query(
          `SELECT 1 FROM public.profiles
           WHERE id = $1::uuid AND role IN ('SUPERVISOR', 'ADMIN')
             AND is_inactive = false AND deleted_at IS NULL`,
          [supervisorProfileId],
        );
        if (supervisor.rowCount !== 1) return { kind: "invalid-supervisor" as const };
      }

      if (vendorUserId && account.role !== "VENDEDOR") {
        const vendor = await client.query<{ display_name: string | null; supervisor_id: string | null }>(
          `SELECT display_name, supervisor_id FROM public.profiles
           WHERE user_id = $1::uuid AND role = 'VENDEDOR'
             AND is_inactive = false AND deleted_at IS NULL`,
          [vendorUserId],
        );
        const profile = vendor.rows[0];
        if (!profile) return { kind: "invalid-vendor" as const };
        if (supervisorProfileId && profile.supervisor_id !== supervisorProfileId) {
          return { kind: "vendor-outside-supervisor" as const };
        }
        vendorName = profile.display_name;
      }

      const counts = await client.query<{
        today_scheduled: string;
        today_completed: string;
        week_scheduled: string;
        week_completed: string;
        month_scheduled: string;
        month_completed: string;
      }>(
        `WITH local_clock AS (
           SELECT timezone('America/Fortaleza', now())::date AS today
         ), period_visits AS MATERIALIZED (
           SELECT v.visit_date, v.completed_at, v.no_visit_reason
           FROM public.visits v
           WHERE v.deleted_at IS NULL
             AND v.visit_date >= $1::date AND v.visit_date <= $2::date
             AND (v.visit_type = 'VENDEDOR' OR v.visit_type IS NULL)
             AND (
               $3::uuid IS NULL
               OR v.assigned_to_user_id = $3::uuid
               OR ($4::text IS NOT NULL AND v.assigned_to_name = $4::text)
             )
             AND (
               $5::uuid IS NULL
               OR EXISTS (
                 SELECT 1 FROM public.profiles p
                 WHERE p.role = 'VENDEDOR' AND p.is_inactive = false AND p.deleted_at IS NULL
                   AND p.supervisor_id = $5::uuid
                   AND (p.user_id = v.assigned_to_user_id OR p.display_name = v.assigned_to_name)
               )
             )
         )
         SELECT
           count(v.visit_date) FILTER (WHERE v.visit_date = c.today)::text AS today_scheduled,
           count(v.visit_date) FILTER (WHERE v.visit_date = c.today AND v.completed_at IS NOT NULL AND v.no_visit_reason IS NULL)::text AS today_completed,
           count(v.visit_date) FILTER (WHERE v.visit_date BETWEEN c.today - (extract(isodow FROM c.today)::integer - 1) AND c.today - (extract(isodow FROM c.today)::integer - 1) + 6)::text AS week_scheduled,
           count(v.visit_date) FILTER (WHERE v.visit_date BETWEEN c.today - (extract(isodow FROM c.today)::integer - 1) AND c.today - (extract(isodow FROM c.today)::integer - 1) + 6 AND v.completed_at IS NOT NULL AND v.no_visit_reason IS NULL)::text AS week_completed,
           count(v.visit_date) FILTER (WHERE v.visit_date BETWEEN date_trunc('month', c.today)::date AND (date_trunc('month', c.today) + interval '1 month - 1 day')::date)::text AS month_scheduled,
           count(v.visit_date) FILTER (WHERE v.visit_date BETWEEN date_trunc('month', c.today)::date AND (date_trunc('month', c.today) + interval '1 month - 1 day')::date AND v.completed_at IS NOT NULL AND v.no_visit_reason IS NULL)::text AS month_completed
         FROM local_clock c
         LEFT JOIN period_visits v ON true
         GROUP BY c.today`,
        [parsed.data.from, parsed.data.to, vendorUserId, vendorName, supervisorProfileId],
      );
      const row = counts.rows[0];
      if (!row) throw new Error("Scheduled visit aggregate returned no row");
      const values = Object.values(row).map(Number);
      if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) {
        throw new Error("Scheduled visit aggregate returned a count outside the safe integer range");
      }
      return {
        kind: "counts" as const,
        data: {
          today: { scheduled: Number(row.today_scheduled), completed: Number(row.today_completed) },
          week: { scheduled: Number(row.week_scheduled), completed: Number(row.week_completed) },
          month: { scheduled: Number(row.month_scheduled), completed: Number(row.month_completed) },
        },
      };
    });

    if (result.kind === "invalid-supervisor") {
      return reply.code(422).send({ code: "INVALID_DASHBOARD_SUPERVISOR", message: "O supervisor selecionado nao possui perfil ativo." });
    }
    if (result.kind === "invalid-vendor") {
      return reply.code(422).send({ code: "INVALID_DASHBOARD_VENDOR", message: "O vendedor selecionado nao possui perfil ativo." });
    }
    if (result.kind === "vendor-outside-supervisor") {
      return reply.code(422).send({ code: "VENDOR_OUTSIDE_SUPERVISOR", message: "O vendedor selecionado nao pertence ao supervisor informado." });
    }
    return reply.send(result.data);
  });

  app.get("/api/dashboard/visits", async (request, reply) => {
    const account = await readDashboardAccount(request, reply, database);
    if (!account) return;
    const parsed = dashboardVisitsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_DASHBOARD_QUERY",
        message: "Informe um intervalo de datas válido para o painel.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }
    if (account.role === "VENDEDOR" && parsed.data.vendorUserId && parsed.data.vendorUserId !== account.id) {
      return reply.code(403).send({ code: "DASHBOARD_VENDOR_SCOPE_FORBIDDEN", message: "O vendedor não pode consultar dados de outra conta." });
    }
    const requestedVendorId = account.role === "VENDEDOR" ? account.id : parsed.data.vendorUserId ?? null;
    const data = await withReadOnlySnapshot(database, async (client) => {
      if (requestedVendorId && account.role !== "VENDEDOR") {
        const vendor = await client.query(
          `SELECT 1 FROM public.profiles
           WHERE user_id = $1::uuid AND role = 'VENDEDOR'
             AND is_inactive = false AND deleted_at IS NULL`,
          [requestedVendorId],
        );
        if (vendor.rowCount !== 1) return { invalidVendor: true as const, rows: [] };
      }
      const result = await client.query(`
        SELECT v.id, v.empresa_id AS cliente_id, v.visit_date, v.completed_at,
               v.no_visit_reason, v.no_visit_observation, v.perfil_visita,
               v.assigned_to_user_id, v.assigned_to_name, v.completed_vidas,
               v.visit_type, v.supervisor_reason, v.register_mode
        FROM public.visits v
        WHERE v.deleted_at IS NULL
          AND v.visit_date >= $1::date AND ($2::date IS NULL OR v.visit_date < $2::date)
          AND (
            ($3::uuid IS NULL AND $4::text IS NULL)
            OR v.assigned_to_user_id = $3::uuid
            OR ($4::text IS NOT NULL AND v.assigned_to_name = $4::text)
          )
          AND (
            $5::text IS NULL
            OR ($5::text = 'VENDEDOR' AND (v.visit_type = 'VENDEDOR' OR v.visit_type IS NULL))
            OR ($5::text = 'SUPERVISOR_RELACIONAMENTO' AND v.visit_type = 'SUPERVISOR_RELACIONAMENTO')
          )
          AND (NOT $6::boolean OR v.completed_at IS NULL)
        ORDER BY v.visit_date ${parsed.data.order === "desc" ? "DESC" : "ASC"}, v.id ${parsed.data.order === "desc" ? "DESC" : "ASC"}
        LIMIT $7::integer
      `, [
        parsed.data.from,
        parsed.data.toExclusive ?? null,
        requestedVendorId,
        account.role === "VENDEDOR" ? account.display_name : null,
        parsed.data.visitType ?? null,
        parsed.data.pendingOnly ?? false,
        parsed.data.limit ?? null,
      ]);
      return { invalidVendor: false as const, rows: result.rows };
    });
    if (data.invalidVendor) {
      return reply.code(422).send({ code: "INVALID_DASHBOARD_VENDOR", message: "O vendedor selecionado não possui perfil ativo." });
    }
    return readDataResponse(reply, data.rows);
  });

  app.get("/api/dashboard/aceites", async (request, reply) => {
    const account = await readDashboardAccount(request, reply, database);
    if (!account) return;
    const range = parseDateRange(request, reply);
    if (!range) return;
    const data = await readData(database, `
      SELECT a.entry_date, a.vendor_user_id, a.vendor_name, a.vidas::double precision AS vidas
      FROM public.aceite_digital a
      WHERE a.deleted_at IS NULL
        AND a.entry_date >= $1::date AND a.entry_date < $2::date
        AND (
          NOT $3::boolean
          OR a.vendor_user_id = $4::uuid
          OR ($5::text IS NOT NULL AND a.vendor_name = $5::text)
        )
      ORDER BY a.entry_date, a.id
    `, [range.from, range.toExclusive, account.role === "VENDEDOR", account.id, account.display_name]);
    return readDataResponse(reply, data);
  });

  app.get("/api/dashboard/empresas", async (request, reply) => {
    const account = await readDashboardAccount(request, reply, database);
    if (!account) return;
    const data = await readData(database, `
      SELECT e.id, e.codigo, e.empresa, e.cidade, e.bairro, e.situacao,
             e.vendedor, e.categoria, e.grupo
      FROM public.empresas e
      WHERE e.deleted_at IS NULL
      ORDER BY e.empresa, e.id
    `);
    return readDataResponse(reply, data);
  });

  app.get("/api/dashboard/profiles", async (request, reply) => {
    const account = await readDashboardAccount(request, reply, database);
    if (!account) return;
    const data = await readData(database, `
      SELECT p.id, p.user_id, p.display_name, p.role, p.supervisor_id
      FROM public.profiles p
      WHERE p.deleted_at IS NULL AND p.is_inactive = false
        AND p.role IN ('VENDEDOR', 'SUPERVISOR', 'ADMIN')
      ORDER BY p.id
    `);
    return readDataResponse(reply, data);
  });

  app.get("/api/dashboard/coverage-companies", async (request, reply) => {
    const account = await readDashboardAccount(request, reply, database);
    if (!account) return;
    if (account.role === "VENDEDOR" && !account.display_name) {
      return reply.code(409).send({ code: "VENDOR_DISPLAY_NAME_REQUIRED", message: "O perfil do vendedor não possui nome de exibição para delimitar a cobertura." });
    }
    const data = await readData(database, `
      SELECT e.data_da_ultima_visita::date AS data_da_ultima_visita,
             e.situacao, e.bairro, e.cidade, e.uf, e.vendedor
      FROM public.empresas e
      WHERE e.deleted_at IS NULL
        AND (NOT $1::boolean OR e.vendedor = $2::text)
      ORDER BY e.data_da_ultima_visita NULLS FIRST, e.vendedor, e.bairro, e.cidade, e.id
    `, [account.role === "VENDEDOR", account.display_name]);
    return readDataResponse(reply, data);
  });

  app.get("/api/dashboard/historical-lives", async (request, reply) => {
    const account = await readDashboardAccount(request, reply, database);
    if (!account) return;
    const data = await readData(database, `
      SELECT date_trunc('month', v.visit_date)::date AS visit_date,
             v.assigned_to_user_id, v.assigned_to_name,
             sum(v.completed_vidas)::double precision AS completed_vidas
      FROM public.visits v
      WHERE v.deleted_at IS NULL AND v.visit_date IS NOT NULL AND v.completed_vidas > 0
        AND (NOT $1::boolean OR v.assigned_to_user_id = $2::uuid)
      GROUP BY date_trunc('month', v.visit_date)::date, v.assigned_to_user_id, v.assigned_to_name
      ORDER BY visit_date, assigned_to_user_id, assigned_to_name
    `, [account.role === "VENDEDOR", account.id]);
    return readDataResponse(reply, data);
  });
};
