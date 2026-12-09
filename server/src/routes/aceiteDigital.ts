import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";
import type { AuthenticatedAccount } from "./auth.js";
import { withRepeatableReadTransaction } from "../transaction.js";
import { getVendorAgendaVisibility } from "../vendorAgendaVisibility.js";
import { writeAudit } from "../audit.js";

const createBodySchema = z.object({
  entry_date: z.iso.date(),
  vidas: z.number().int().min(0).max(2_147_483_647),
}).strict();
const summaryQuerySchema = z.object({ entryDate: z.iso.date() }).strict();

type AcceptanceRow = {
  id: string;
  vendor_user_id: string;
  vendor_name: string | null;
  entry_date: string;
  vidas: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

type PendingDateRow = {
  entry_date: string;
  total_visits: string;
  unfinished_visits: string;
};

const isUniqueConflict = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && "constraint" in error &&
  (error as { code?: string; constraint?: string }).code === "23505" &&
  (error as { constraint?: string }).constraint === "aceite_digital_vendor_entry_date_unique";

export const registerAcceptanceRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/aceite-digital/pending-dates", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "ACCEPTANCE_PENDING_DATES_FORBIDDEN", message: "Este recurso é exclusivo para vendedores." });
    }

    const result = await database.query<PendingDateRow>(
      `
        WITH clock AS (
          SELECT timezone('America/Fortaleza', now())::date AS today
        ), required AS (
          SELECT v.visit_date,
                 count(*)::text AS total_visits,
                 count(*) FILTER (WHERE v.completed_at IS NULL)::text AS unfinished_visits
          FROM public.visits v
          CROSS JOIN clock c
          WHERE v.visit_date <= c.today
            AND v.visit_type = 'VENDEDOR'
            AND (v.assigned_to_user_id = $1::uuid OR v.assigned_to_name = $2::text)
          GROUP BY v.visit_date
        )
        SELECT required.visit_date::text AS entry_date,
               required.total_visits,
               required.unfinished_visits
        FROM required
        WHERE NOT EXISTS (
          SELECT 1
          FROM public.aceite_digital a
          WHERE a.vendor_user_id = $1::uuid
            AND a.entry_date = required.visit_date
        )
        ORDER BY required.visit_date ASC
      `,
      [account.id, account.display_name],
    );

    const data = result.rows.map((row) => {
      const totalVisits = Number(row.total_visits);
      const unfinishedVisits = Number(row.unfinished_visits);
      if (!Number.isSafeInteger(totalVisits) || !Number.isSafeInteger(unfinishedVisits)) {
        throw new Error(`Acceptance visit count exceeds JavaScript's safe integer range for ${row.entry_date}`);
      }
      return { entry_date: row.entry_date, total_visits: totalVisits, unfinished_visits: unfinishedVisits };
    });
    return reply.send({ data });
  });

  app.get("/api/aceite-digital/summary", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "ACCEPTANCE_SUMMARY_FORBIDDEN", message: "Apenas supervisores e assistentes podem consultar o resumo." });
    }

    const parsed = summaryQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_ACCEPTANCE_SUMMARY_QUERY",
        message: "Informe uma data válida para consultar o resumo de aceite digital.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const result = await database.query<AcceptanceRow>(
      `SELECT id, vendor_user_id, vendor_name, entry_date::text AS entry_date, vidas,
              created_by, created_at::text AS created_at, updated_at::text AS updated_at
       FROM public.aceite_digital
       WHERE entry_date = $1::date
       ORDER BY vendor_name ASC NULLS LAST, vendor_user_id, id`,
      [parsed.data.entryDate],
    );
    return reply.send({ data: result.rows });
  });

  app.post("/api/aceite-digital", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "ACCEPTANCE_CREATE_FORBIDDEN", message: "Apenas vendedores podem registrar o próprio aceite digital." });
    }

    const parsed = createBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_ACCEPTANCE",
        message: "Os dados do aceite digital são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    try {
      const inserted = await withRepeatableReadTransaction(database, async (client) => {
        const visibility = await getVendorAgendaVisibility(client, account);
        const eligibility = await client.query<{
          today: string;
          has_visits: boolean;
          already_registered: boolean;
        }>(
          `
            SELECT timezone('America/Fortaleza', now())::date::text AS today,
                   EXISTS (
                     SELECT 1 FROM public.visits v
                     WHERE v.visit_date = $1::date
                       AND v.visit_type = 'VENDEDOR'
                       AND (v.assigned_to_user_id = $2::uuid OR v.assigned_to_name = $3::text)
                   ) AS has_visits,
                   EXISTS (
                     SELECT 1 FROM public.aceite_digital a
                     WHERE a.vendor_user_id = $2::uuid AND a.entry_date = $1::date
                   ) AS already_registered
          `,
          [parsed.data.entry_date, account.id, account.display_name],
        );
        const row = eligibility.rows[0];
        if (!row) throw new Error(`Acceptance eligibility query returned no row for account ${account.id}`);
        if (parsed.data.entry_date > row.today) return { kind: "future-date" as const };
        if (!row.has_visits) return { kind: "no-visits" as const };
        if (parsed.data.entry_date > visibility.max_visible_date) {
          return { kind: "date-not-released" as const, maxVisibleDate: visibility.max_visible_date };
        }
        if (row.already_registered) return { kind: "already-registered" as const };

        const result = await client.query<AcceptanceRow>(
          `INSERT INTO public.aceite_digital
             (vendor_user_id, vendor_name, entry_date, vidas, created_by)
           VALUES ($1::uuid, $2, $3::date, $4, $1::uuid)
           RETURNING id, vendor_user_id, vendor_name, entry_date::text AS entry_date, vidas,
                     created_by, created_at::text AS created_at, updated_at::text AS updated_at`,
          [account.id, account.display_name, parsed.data.entry_date, parsed.data.vidas],
        );
        const accepted = result.rows[0];
        if (!accepted) throw new Error(`Acceptance insert returned no row for account ${account.id}`);
        await writeAudit(client, account, "aceite_digital", "INSERT", accepted.id, null, accepted);
        return { kind: "created" as const, acceptance: accepted };
      });

      if (inserted.kind === "future-date") {
        return reply.code(422).send({ code: "ACCEPTANCE_DATE_IN_FUTURE", message: "Não é permitido registrar aceite de uma data futura." });
      }
      if (inserted.kind === "no-visits") {
        return reply.code(409).send({ code: "ACCEPTANCE_DATE_HAS_NO_VISITS", message: "Não há visitas do vendedor nessa data para exigir aceite digital." });
      }
      if (inserted.kind === "date-not-released") {
        return reply.code(409).send({ code: "ACCEPTANCE_DATE_NOT_RELEASED", message: `A data ainda não está liberada. Limite atual: ${inserted.maxVisibleDate}.` });
      }
      if (inserted.kind === "already-registered") {
        return reply.code(409).send({ code: "ACCEPTANCE_ALREADY_REGISTERED", message: "O aceite digital já foi registrado para esta data." });
      }
      return reply.code(201).send({ data: inserted.acceptance });
    } catch (error) {
      if (isUniqueConflict(error)) {
        return reply.code(409).send({ code: "ACCEPTANCE_ALREADY_REGISTERED", message: "O aceite digital já foi registrado para esta data." });
      }
      throw error;
    }
  });
};
