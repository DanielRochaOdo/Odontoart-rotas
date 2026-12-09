import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const paramsSchema = z.object({ routeId: z.string().uuid() }).strict();
const bodySchema = z.object({ stop_ids: z.array(z.string().uuid()).min(1).max(500) }).strict();

const sendInvalidRequest = (reply: FastifyReply, code: string, issues: z.core.$ZodIssue[]) =>
  reply.code(400).send({
    code,
    message: "A ordem enviada para as paradas da rota é inválida.",
    issues: issues.map(({ path, code: issueCode }) => ({ path, code: issueCode })),
  });

export const registerRouteStopOrderRoutes = (app: FastifyInstance, database: Pool) => {
  app.patch("/api/routes/:routeId/stops/order", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "ROUTE_STOP_ORDER_FORBIDDEN", message: "Apenas supervisores e assistentes podem reordenar paradas." });
    }

    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return sendInvalidRequest(reply, "INVALID_ROUTE_ID", params.error.issues);
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) return sendInvalidRequest(reply, "INVALID_ROUTE_STOP_ORDER", parsed.error.issues);
    if (new Set(parsed.data.stop_ids).size !== parsed.data.stop_ids.length) {
      return reply.code(400).send({ code: "DUPLICATE_ROUTE_STOP_IDS", message: "A ordem contém paradas repetidas." });
    }

    const result = await withTransaction(database, async (client) => {
      const route = await client.query<{ id: string }>(
        "SELECT id FROM public.routes WHERE id = $1::uuid FOR UPDATE",
        [params.data.routeId],
      );
      if (route.rowCount !== 1) return { kind: "route-not-found" as const };

      const currentStops = await client.query<{ id: string }>(
        "SELECT id FROM public.route_stops WHERE route_id = $1::uuid ORDER BY id FOR UPDATE",
        [params.data.routeId],
      );
      const currentIds = currentStops.rows.map(({ id }) => id).sort();
      const requestedIds = [...parsed.data.stop_ids].sort();
      if (currentIds.length !== requestedIds.length || currentIds.some((id, index) => id !== requestedIds[index])) {
        return { kind: "stop-set-changed" as const };
      }

      const changedStops = await client.query<{
        id: string;
        old_data: Record<string, unknown>;
        new_data: Record<string, unknown>;
      }>(
        `WITH requested AS MATERIALIZED (
           SELECT stop_id, ordinal::integer AS stop_order
           FROM unnest($2::uuid[]) WITH ORDINALITY AS input(stop_id, ordinal)
         ), previous AS MATERIALIZED (
           SELECT s.id, s.stop_order, to_jsonb(s) AS old_data, requested.stop_order AS new_order
           FROM public.route_stops s
           JOIN requested ON requested.stop_id = s.id
           WHERE s.route_id = $1::uuid
         ), updated AS (
           UPDATE public.route_stops s
           SET stop_order = previous.new_order
           FROM previous
           WHERE s.id = previous.id
             AND s.stop_order IS DISTINCT FROM previous.new_order
           RETURNING s.id, to_jsonb(s) AS new_data
         )
         SELECT updated.id, previous.old_data, updated.new_data
         FROM updated
         JOIN previous ON previous.id = updated.id
         ORDER BY updated.id`,
        [params.data.routeId, parsed.data.stop_ids],
      );
      for (const stop of changedStops.rows) {
        await writeAudit(client, account, "route_stops", "UPDATE", stop.id, stop.old_data, stop.new_data);
      }
      return { kind: "ordered" as const, changed: changedStops.rows.length };
    });

    if (result.kind === "route-not-found") return reply.code(404).send({ code: "ROUTE_NOT_FOUND", message: "Rota não encontrada." });
    if (result.kind === "stop-set-changed") {
      return reply.code(409).send({ code: "ROUTE_STOP_SET_CHANGED", message: "As paradas da rota foram alteradas desde a leitura. Atualize a lista antes de reordenar." });
    }
    return reply.send({ data: { changed: result.changed } });
  });
};
