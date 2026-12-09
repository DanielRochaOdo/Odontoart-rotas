import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";
import type { AuthenticatedAccount } from "./auth.js";
import { withTransaction } from "../transaction.js";
import { writeAudit } from "../audit.js";

const uuidSchema = z.string().uuid();
const routeIdParamsSchema = z.object({ routeId: uuidSchema }).strict();
const stopIdParamsSchema = z.object({ stopId: uuidSchema }).strict();
const routeBodySchema = z.object({
  name: z.string().trim().min(1),
  date: z.iso.date().nullable().optional(),
  assigned_to_user_id: uuidSchema.nullable().optional(),
}).strict();
const routeStopBodySchema = z.object({
  route_id: uuidSchema,
  empresa_id: uuidSchema.nullable().optional(),
  stop_order: z.number().int().min(1).max(2_147_483_647).nullable().optional(),
  notes: z.string().nullable().optional(),
}).strict();

const canManageRoutes = (account: AuthenticatedAccount) =>
  hasSupervisorAccess(account.role) || account.role === "ASSISTENTE";

const requireRouteManager = (account: AuthenticatedAccount, reply: FastifyReply) => {
  if (canManageRoutes(account)) return true;
  reply.code(403).send({ code: "ROUTE_MANAGEMENT_FORBIDDEN", message: "Apenas supervisores e assistentes podem alterar rotas." });
  return false;
};

const sendValidationError = (reply: FastifyReply, code: string, issues: z.core.$ZodIssue[]) =>
  reply.code(400).send({
    code,
    message: "Os dados enviados para a operação de rotas são inválidos.",
    issues: issues.map(({ path, code: issueCode }) => ({ path, code: issueCode })),
  });

const requireSameOriginForMutation = (request: FastifyRequest, reply: FastifyReply) =>
  requireSameOrigin(request, reply);

export const registerRouteRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/routes", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;

    const result = await database.query(
      `SELECT r.id, r.name, r.date, r.assigned_to_user_id,
              p.display_name AS assigned_to_name,
              r.created_by, r.created_at
       FROM public.routes r
       LEFT JOIN public.profiles p ON p.user_id = r.assigned_to_user_id
       WHERE $1::text <> 'VENDEDOR' OR r.assigned_to_user_id = $2::uuid
       ORDER BY r.date DESC NULLS FIRST, r.id`,
      [account.role, account.id],
    );
    return reply.send({ data: result.rows });
  });

  app.get("/api/routes/:routeId/stops", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const parsed = routeIdParamsSchema.safeParse(request.params);
    if (!parsed.success) return sendValidationError(reply, "INVALID_ROUTE_ID", parsed.error.issues);

    const result = await database.query<{
      stop_id: string | null;
      route_id: string | null;
      empresa_id: string | null;
      stop_order: number | null;
      notes: string | null;
      empresa_codigo: string | null;
      empresa_nome: string | null;
      nome_fantasia: string | null;
      endereco: string | null;
      complemento: string | null;
      bairro: string | null;
      cidade: string | null;
      uf: string | null;
      latitude: number | null;
      longitude: number | null;
    }>(
      `SELECT s.id AS stop_id,
              r.id AS route_id,
              s.empresa_id,
              s.stop_order,
              s.notes,
              e.codigo AS empresa_codigo,
              e.empresa AS empresa_nome,
              e.nome_fantasia,
              e.endereco,
              e.complemento,
              e.bairro,
              e.cidade,
              e.uf,
              e.latitude,
              e.longitude
       FROM public.routes r
       LEFT JOIN public.route_stops s ON s.route_id = r.id
       LEFT JOIN public.empresas e ON e.id = s.empresa_id
       WHERE r.id = $1::uuid
         AND ($2::text <> 'VENDEDOR' OR r.assigned_to_user_id = $3::uuid)
       ORDER BY s.stop_order ASC NULLS LAST, s.id`,
      [parsed.data.routeId, account.role, account.id],
    );

    if (result.rows.length === 0) {
      return reply.code(404).send({ code: "ROUTE_NOT_FOUND", message: "Rota não encontrada." });
    }

    const data = result.rows.flatMap((row) => {
      if (!row.stop_id || !row.route_id) return [];
      return [{
        id: row.stop_id,
        route_id: row.route_id,
        cliente_id: row.empresa_id,
        stop_order: row.stop_order,
        notes: row.notes,
        cliente: row.empresa_id ? {
          id: row.empresa_id,
          codigo: row.empresa_codigo,
          empresa: row.empresa_nome,
          nome_fantasia: row.nome_fantasia,
          endereco: row.endereco,
          complemento: row.complemento,
          bairro: row.bairro,
          cidade: row.cidade,
          uf: row.uf,
          latitude: row.latitude,
          longitude: row.longitude,
        } : null,
      }];
    });
    return reply.send({ data });
  });

  app.post("/api/routes", async (request, reply) => {
    if (!requireSameOriginForMutation(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!requireRouteManager(account, reply)) return;

    const parsed = routeBodySchema.safeParse(request.body);
    if (!parsed.success) return sendValidationError(reply, "INVALID_ROUTE", parsed.error.issues);
    const assignedTo = parsed.data.assigned_to_user_id ?? null;

    const result = await withTransaction(database, async (client) => {
      const routeDate = parsed.data.date ?? null;
      if (assignedTo) {
        const assignedUser = await client.query(
          "SELECT 1 FROM public.app_users WHERE id = $1::uuid",
          [assignedTo],
        );
        if (assignedUser.rowCount !== 1) {
          return { kind: "invalid-assignee" as const };
        }
      }

      if (assignedTo && routeDate) {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::date::text, 0))",
          [assignedTo, routeDate],
        );
        const existing = await client.query<{ id: string; name: string }>(
          `SELECT id, name
           FROM public.routes
           WHERE assigned_to_user_id = $1::uuid AND date = $2::date
           ORDER BY id
           LIMIT 1`,
          [assignedTo, routeDate],
        );
        if (existing.rows[0]) {
          return { kind: "assignment-exists" as const, route: existing.rows[0] };
        }
      }

      const inserted = await client.query(
        `INSERT INTO public.routes (name, date, assigned_to_user_id, created_by)
         VALUES (public.normalize_upper($1), $2, $3, $4)
         RETURNING id, name, date, assigned_to_user_id, created_by, created_at`,
        [parsed.data.name, parsed.data.date ?? null, assignedTo, account.id],
      );
      const created = inserted.rows[0];
      await writeAudit(client, account, "routes", "INSERT", created.id, null, created);
      return { kind: "created" as const, route: created };
    });

    if (result.kind === "invalid-assignee") {
      return reply.code(422).send({ code: "INVALID_ROUTE_ASSIGNEE", message: "O usuário atribuído à rota não existe." });
    }
    if (result.kind === "assignment-exists") {
      return reply.code(409).send({
        code: "ROUTE_ASSIGNMENT_ALREADY_EXISTS",
        message: "J\u00e1 existe uma rota para este respons\u00e1vel nesta data. Abra a rota existente para adicionar paradas.",
        route: result.route,
      });
    }
    return reply.code(201).send(result.route);
  });

  app.delete("/api/routes/:routeId", async (request, reply) => {
    if (!requireSameOriginForMutation(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!requireRouteManager(account, reply)) return;
    const parsed = routeIdParamsSchema.safeParse(request.params);
    if (!parsed.success) return sendValidationError(reply, "INVALID_ROUTE_ID", parsed.error.issues);

    const routeId = parsed.data.routeId;
    const deleted = await withTransaction(database, async (client) => {
      const existingRoute = await client.query<{ id: string; data: unknown }>(
        "SELECT id, to_jsonb(r) AS data FROM public.routes r WHERE id = $1::uuid FOR UPDATE",
        [routeId],
      );
      const route = existingRoute.rows[0];
      if (!route) return false;

      await client.query(
        `WITH previous AS MATERIALIZED (
           SELECT v.id, to_jsonb(v) AS old_data
           FROM public.visits v
           WHERE v.route_id = $1::uuid
           FOR UPDATE
         ), updated AS (
           UPDATE public.visits v
           SET route_id = NULL, updated_at = now()
           FROM previous p
           WHERE v.id = p.id
           RETURNING v.id, to_jsonb(v) AS new_data
         )
         INSERT INTO public.audit_logs
           (table_name, action, record_id, user_id, user_name, old_data, new_data)
         SELECT 'visits', 'UPDATE', u.id::text, $2::uuid, $3, p.old_data, u.new_data
         FROM previous p
         JOIN updated u ON u.id = p.id`,
        [routeId, account.id, account.display_name],
      );

      await client.query(
        `WITH deleted AS (
           DELETE FROM public.route_stops
           WHERE route_id = $1::uuid
           RETURNING *
         )
         INSERT INTO public.audit_logs
           (table_name, action, record_id, user_id, user_name, old_data)
         SELECT 'route_stops', 'DELETE', id::text, $2::uuid, $3, to_jsonb(deleted)
         FROM deleted`,
        [routeId, account.id, account.display_name],
      );

      const deletedRoute = await client.query<{ data: unknown }>(
        "DELETE FROM public.routes AS r WHERE r.id = $1::uuid RETURNING to_jsonb(r) AS data",
        [routeId],
      );
      if (deletedRoute.rowCount !== 1) throw new Error(`Locked route disappeared before deletion: ${routeId}`);
      await writeAudit(client, account, "routes", "DELETE", routeId, route.data, null);
      return true;
    });

    if (!deleted) return reply.code(404).send({ code: "ROUTE_NOT_FOUND", message: "Rota não encontrada." });

    return reply.code(204).send();
  });

  app.post("/api/route-stops", async (request, reply) => {
    if (!requireSameOriginForMutation(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!requireRouteManager(account, reply)) return;

    const parsed = routeStopBodySchema.safeParse(request.body);
    if (!parsed.success) return sendValidationError(reply, "INVALID_ROUTE_STOP", parsed.error.issues);
    const result = await withTransaction(database, async (client) => {
      const route = await client.query("SELECT id FROM public.routes WHERE id = $1::uuid FOR KEY SHARE", [parsed.data.route_id]);
      if (route.rowCount !== 1) return { kind: "route-not-found" as const };
      if (parsed.data.empresa_id) {
        const empresa = await client.query("SELECT id FROM public.empresas WHERE id = $1::uuid FOR KEY SHARE", [parsed.data.empresa_id]);
        if (empresa.rowCount !== 1) return { kind: "empresa-not-found" as const };
      }

      const inserted = await client.query(
        `INSERT INTO public.route_stops (route_id, empresa_id, stop_order, notes)
         VALUES ($1, $2, $3, public.normalize_upper($4))
         RETURNING id, route_id, empresa_id, stop_order, notes`,
        [parsed.data.route_id, parsed.data.empresa_id ?? null, parsed.data.stop_order ?? null, parsed.data.notes ?? null],
      );
      const created = inserted.rows[0];
      await writeAudit(client, account, "route_stops", "INSERT", created.id, null, created);
      const company = created.empresa_id
        ? await client.query(
          `SELECT id, codigo, empresa, nome_fantasia, endereco, complemento, bairro, cidade, uf, latitude, longitude
           FROM public.empresas WHERE id = $1::uuid`,
          [created.empresa_id],
        )
        : null;
      return { kind: "created" as const, stop: {
        id: created.id,
        route_id: created.route_id,
        cliente_id: created.empresa_id,
        stop_order: created.stop_order,
        notes: created.notes,
        cliente: company?.rows[0] ?? null,
      } };
    });

    if (result.kind === "route-not-found") {
      return reply.code(404).send({ code: "ROUTE_NOT_FOUND", message: "Rota não encontrada." });
    }
    if (result.kind === "empresa-not-found") {
      return reply.code(404).send({ code: "EMPRESA_NOT_FOUND", message: "Empresa não encontrada." });
    }
    return reply.code(201).send(result.stop);
  });

  app.delete("/api/route-stops/:stopId", async (request, reply) => {
    if (!requireSameOriginForMutation(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!requireRouteManager(account, reply)) return;
    const parsed = stopIdParamsSchema.safeParse(request.params);
    if (!parsed.success) return sendValidationError(reply, "INVALID_ROUTE_STOP_ID", parsed.error.issues);

    const deleted = await withTransaction(database, async (client) => {
      const initialStop = await client.query<{ route_id: string | null }>(
        "SELECT route_id FROM public.route_stops WHERE id = $1::uuid",
        [parsed.data.stopId],
      );
      const initialRouteId = initialStop.rows[0]?.route_id;
      if (!initialStop.rows[0]) return false;

      if (initialRouteId) {
        const route = await client.query<{ id: string }>(
          "SELECT id FROM public.routes WHERE id = $1::uuid FOR UPDATE",
          [initialRouteId],
        );
        if (!route.rows[0]) return false;
      }

      const selectedStop = await client.query<{ route_id: string | null; empresa_id: string | null; data: unknown }>(
        "SELECT route_id, empresa_id, to_jsonb(s) AS data FROM public.route_stops s WHERE id = $1::uuid FOR UPDATE",
        [parsed.data.stopId],
      );
      const stop = selectedStop.rows[0];
      if (!stop) return false;
      if (stop.route_id !== initialRouteId) {
        throw new Error(`Route stop ${parsed.data.stopId} changed routes while it was being deleted`);
      }

      if (stop.route_id && stop.empresa_id) {
        const visits = await client.query<{ id: string; data: Record<string, unknown> }>(
          `SELECT id, to_jsonb(v) AS data
           FROM public.visits v
           WHERE v.route_id = $1::uuid
             AND v.empresa_id = $2::uuid
             AND v.completed_at IS NULL
           ORDER BY v.id
           FOR UPDATE`,
          [stop.route_id, stop.empresa_id],
        );
        if (visits.rows.length > 0) {
          const updated = await client.query<{ id: string; data: Record<string, unknown> }>(
            `UPDATE public.visits AS v
             SET route_id = NULL, updated_at = now()
             WHERE v.id = ANY($1::uuid[])
             RETURNING v.id, to_jsonb(v) AS data`,
            [visits.rows.map(({ id }) => id)],
          );
          const updatedById = new Map(updated.rows.map((visit) => [visit.id, visit.data]));
          for (const visit of visits.rows) {
            const newData = updatedById.get(visit.id);
            if (!newData) throw new Error(`Visit ${visit.id} disappeared while deleting route stop ${parsed.data.stopId}`);
            await writeAudit(client, account, "visits", "UPDATE", visit.id, visit.data, newData);
          }
        }
      }

      const removed = await client.query<{ data: unknown }>(
        "DELETE FROM public.route_stops AS s WHERE s.id = $1::uuid RETURNING to_jsonb(s) AS data",
        [parsed.data.stopId],
      );
      const row = removed.rows[0];
      if (!row) throw new Error(`Locked route stop ${parsed.data.stopId} disappeared before deletion`);
      await writeAudit(client, account, "route_stops", "DELETE", parsed.data.stopId, row.data, null);
      return true;
    });

    if (!deleted) return reply.code(404).send({ code: "ROUTE_STOP_NOT_FOUND", message: "Parada de rota não encontrada." });

    return reply.code(204).send();
  });

  app.get("/api/profiles/lookups", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManageRoutes(account)) {
      return reply.code(403).send({ code: "PROFILE_LOOKUP_FORBIDDEN", message: "Apenas supervisores e assistentes podem consultar os perfis de gestão de rotas." });
    }

    const result = await database.query(
      `SELECT id, user_id, display_name, role, supervisor_id
       FROM public.profiles
       WHERE is_inactive = false
       ORDER BY display_name ASC NULLS LAST, user_id`,
    );
    return reply.send({ data: result.rows });
  });
};
