import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const actionIdSchema = z.object({ actionId: z.string().uuid() }).strict();
const createActionSchema = z.object({
  start_date: z.iso.date(),
  end_date: z.iso.date(),
  notes: z.string().trim().min(1).max(10_000),
}).strict().refine((value) => value.end_date >= value.start_date, {
  path: ["end_date"],
  message: "The end date must not precede the start date.",
});
const createCompletionSchema = z.object({
  action_id: z.string().uuid(),
  route_date: z.iso.date(),
  vendor_name: z.string().trim().max(200).nullable().optional(),
  company_name: z.string().trim().max(500).nullable().optional(),
  completed: z.boolean(),
  reason: z.string().trim().max(10_000).nullable().optional(),
}).strict().superRefine((value, context) => {
  if (!value.completed && !value.reason?.trim()) {
    context.addIssue({ code: "custom", path: ["reason"], message: "A reason is required when the action was not completed." });
  }
});

const canManage = (role: string) => hasSupervisorAccess(role) || role === "ASSISTENTE";

export const registerRouteActionRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/route-actions", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManage(account.role) && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "ROUTE_ACTION_LIST_FORBIDDEN", message: "Perfil sem acesso às ações de rota." });
    }

    const result = await database.query(
      `SELECT id, start_date, end_date, notes, active, created_at
       FROM public.route_actions
       WHERE ($1::boolean OR active = true)
       ORDER BY start_date ASC, id ASC`,
      [canManage(account.role)],
    );
    return reply.send({ data: result.rows });
  });

  app.get("/api/route-actions/completions", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManage(account.role) && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "ROUTE_ACTION_COMPLETION_LIST_FORBIDDEN", message: "Perfil sem acesso aos registros das ações de rota." });
    }

    const result = await database.query(
      `SELECT id, action_id, route_date, vendor_user_id, vendor_name, company_name,
              completed, reason, completed_at
       FROM public.route_action_completions
       WHERE ($1::boolean OR vendor_user_id = $2::uuid)
       ORDER BY route_date ASC, id ASC`,
      [canManage(account.role), account.id],
    );
    return reply.send({ data: result.rows });
  });

  app.post("/api/route-actions", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManage(account.role)) {
      return reply.code(403).send({ code: "ROUTE_ACTION_CREATE_FORBIDDEN", message: "Apenas supervisores e assistentes podem criar ações de rota." });
    }
    const parsed = createActionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_ROUTE_ACTION",
        message: "Os dados da ação de rota são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const action = await withTransaction(database, async (client) => {
      const inserted = await client.query<{ data: Record<string, unknown> }>(
        `INSERT INTO public.route_actions AS action (start_date, end_date, notes, created_by)
         VALUES ($1::date, $2::date, $3, $4::uuid)
         RETURNING to_jsonb(action) AS data`,
        [parsed.data.start_date, parsed.data.end_date, parsed.data.notes, account.id],
      );
      const data = inserted.rows[0]?.data;
      if (!data) throw new Error("Route action insertion returned no row");
      await writeAudit(client, account, "route_actions", "INSERT", String(data.id), null, data);
      return data;
    });
    return reply.code(201).send({ data: action });
  });

  app.delete("/api/route-actions/:actionId", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManage(account.role)) {
      return reply.code(403).send({ code: "ROUTE_ACTION_DELETE_FORBIDDEN", message: "Apenas supervisores e assistentes podem excluir ações de rota." });
    }
    const params = actionIdSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ code: "INVALID_ROUTE_ACTION_ID", message: "Identificador da ação de rota inválido." });
    }

    const deleted = await withTransaction(database, async (client) => {
      const selected = await client.query<{ data: Record<string, unknown> }>(
        "SELECT to_jsonb(action) AS data FROM public.route_actions action WHERE action.id = $1::uuid FOR UPDATE",
        [params.data.actionId],
      );
      const action = selected.rows[0]?.data;
      if (!action) return false;

      const completions = await client.query<{ id: string; data: Record<string, unknown> }>(
        `SELECT completion.id, to_jsonb(completion) AS data
         FROM public.route_action_completions completion
         WHERE completion.action_id = $1::uuid
         ORDER BY completion.id
         FOR UPDATE`,
        [params.data.actionId],
      );
      for (const completion of completions.rows) {
        await writeAudit(client, account, "route_action_completions", "DELETE", completion.id, completion.data, null);
      }
      const removal = await client.query(
        "DELETE FROM public.route_actions WHERE id = $1::uuid",
        [params.data.actionId],
      );
      if (removal.rowCount !== 1) throw new Error(`Locked route action disappeared before deletion: ${params.data.actionId}`);
      await writeAudit(client, account, "route_actions", "DELETE", params.data.actionId, action, null);
      return true;
    });

    if (!deleted) return reply.code(404).send({ code: "ROUTE_ACTION_NOT_FOUND", message: "A ação de rota não foi encontrada." });
    return reply.code(204).send();
  });

  app.post("/api/route-actions/completions", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "ROUTE_ACTION_COMPLETION_CREATE_FORBIDDEN", message: "Apenas vendedores podem registrar ações de rota." });
    }
    const parsed = createCompletionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_ROUTE_ACTION_COMPLETION",
        message: "Os dados do registro da ação de rota são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const completion = await withTransaction(database, async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::date::text || ':' || $3::text, 0))",
        [parsed.data.action_id, parsed.data.route_date, account.id],
      );
      const action = await client.query<{ id: string }>(
        `SELECT id FROM public.route_actions
         WHERE id = $1::uuid AND active = true
           AND start_date <= $2::date AND end_date >= $2::date
         FOR SHARE`,
        [parsed.data.action_id, parsed.data.route_date],
      );
      if (action.rowCount !== 1) return { kind: "action-not-active" as const };

      const previousResult = await client.query<{ data: Record<string, unknown> }>(
        `SELECT to_jsonb(completion) AS data
         FROM public.route_action_completions completion
         WHERE completion.action_id = $1::uuid
           AND completion.route_date = $2::date
           AND completion.vendor_user_id = $3::uuid
         FOR UPDATE`,
        [parsed.data.action_id, parsed.data.route_date, account.id],
      );
      const previous = previousResult.rows[0]?.data ?? null;
      const values = [
        parsed.data.vendor_name ?? null,
        parsed.data.company_name ?? null,
        parsed.data.completed,
        parsed.data.reason?.trim() || null,
      ] as const;
      const sameValue = previous !== null &&
        previous.vendor_name === values[0] &&
        previous.company_name === values[1] &&
        previous.completed === values[2] &&
        previous.reason === values[3];
      if (sameValue) return { kind: "saved" as const, data: previous };

      const saved = previous === null
        ? await client.query<{ data: Record<string, unknown> }>(
            `INSERT INTO public.route_action_completions AS completion
               (action_id, route_date, vendor_user_id, vendor_name, company_name, completed, reason)
             VALUES ($1::uuid, $2::date, $3::uuid, $4, $5, $6, $7)
             RETURNING to_jsonb(completion) AS data`,
            [parsed.data.action_id, parsed.data.route_date, account.id, ...values],
          )
        : await client.query<{ data: Record<string, unknown> }>(
            `UPDATE public.route_action_completions AS completion
             SET vendor_name = $4,
                 company_name = $5,
                 completed = $6,
                 reason = $7
             WHERE completion.action_id = $1::uuid
               AND completion.route_date = $2::date
               AND completion.vendor_user_id = $3::uuid
             RETURNING to_jsonb(completion) AS data`,
            [parsed.data.action_id, parsed.data.route_date, account.id, ...values],
          );
      const next = saved.rows[0]?.data;
      if (!next) throw new Error("Route action completion write returned no row");
      await writeAudit(
        client,
        account,
        "route_action_completions",
        previous === null ? "INSERT" : "UPDATE",
        String(next.id),
        previous,
        next,
      );
      return { kind: "saved" as const, data: next };
    });

    if (completion.kind === "action-not-active") {
      return reply.code(409).send({ code: "ROUTE_ACTION_NOT_ACTIVE", message: "A ação não está ativa nesta data." });
    }
    return reply.send({ data: completion.data });
  });
};
