import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const dateQuerySchema = z.object({ date: z.iso.date() }).strict();
const rangeQuerySchema = z.object({ from: z.iso.date(), to: z.iso.date() }).strict().superRefine((value, context) => {
  if (value.from > value.to) context.addIssue({ code: "custom", path: ["to"], message: "The end date must not precede the start date." });
  const days = (Date.parse(`${value.to}T00:00:00Z`) - Date.parse(`${value.from}T00:00:00Z`)) / 86_400_000;
  if (days > 366) context.addIssue({ code: "custom", path: ["to"], message: "Route event range cannot exceed one calendar year." });
});
const eventBodySchema = z.object({
  event_date: z.iso.date(),
  event_type: z.enum(["TREINAMENTO", "REUNIAO"]),
  event_time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/).nullable().optional(),
  notes: z.string().trim().max(5000).nullable().optional(),
}).strict();
const eventIdSchema = z.object({ eventId: z.uuid() }).strict();

const canManageRouteEvents = (role: string) => hasSupervisorAccess(role) || role === "ASSISTENTE";

export const registerRouteEventRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/route-events", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManageRouteEvents(account.role)) {
      return reply.code(403).send({ code: "ROUTE_EVENT_READ_FORBIDDEN", message: "Apenas supervisores e assistentes podem consultar eventos de rota." });
    }
    const byDate = dateQuerySchema.safeParse(request.query);
    const byRange = rangeQuerySchema.safeParse(request.query);
    const query = byDate.success
      ? { kind: "date" as const, data: byDate.data }
      : byRange.success
        ? { kind: "range" as const, data: byRange.data }
        : null;
    if (!query) {
      return reply.code(400).send({ code: "INVALID_ROUTE_EVENT_QUERY", message: "Informe uma data ou um intervalo válido para consultar eventos." });
    }
    const result = query.kind === "date"
      ? await database.query(
        `SELECT id, event_date::text, event_type, event_time::text, notes, created_by, created_at
         FROM public.route_events WHERE event_date = $1::date
         ORDER BY event_time ASC NULLS LAST, created_at ASC, id ASC`,
        [query.data.date],
      )
      : await database.query(
        `SELECT id, event_date::text, event_type, event_time::text, notes, created_by, created_at
         FROM public.route_events WHERE event_date >= $1::date AND event_date <= $2::date
         ORDER BY event_date ASC, event_time ASC NULLS LAST, created_at ASC, id ASC`,
        [query.data.from, query.data.to],
      );
    return reply.send({ data: result.rows });
  });

  app.post("/api/route-events", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManageRouteEvents(account.role)) {
      return reply.code(403).send({ code: "ROUTE_EVENT_WRITE_FORBIDDEN", message: "Apenas supervisores e assistentes podem registrar eventos de rota." });
    }
    const parsed = eventBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({
      code: "INVALID_ROUTE_EVENT",
      message: "Os dados do evento de rota são inválidos.",
      issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
    });
    const created = await withTransaction(database, async (client) => {
      const result = await client.query(
        `INSERT INTO public.route_events (event_date, event_type, event_time, notes, created_by)
         VALUES ($1::date, $2::text, $3::time, $4::text, $5::uuid)
         RETURNING id, event_date::text, event_type, event_time::text, notes, created_by, created_at`,
        [parsed.data.event_date, parsed.data.event_type, parsed.data.event_time ?? null, parsed.data.notes ?? null, account.id],
      );
      const event = result.rows[0];
      if (!event) throw new Error("Route event insert returned no row");
      await writeAudit(client, account, "route_events", "INSERT", event.id, null, event);
      return event;
    });
    return reply.code(201).send(created);
  });

  app.delete("/api/route-events/:eventId", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManageRouteEvents(account.role)) {
      return reply.code(403).send({ code: "ROUTE_EVENT_WRITE_FORBIDDEN", message: "Apenas supervisores e assistentes podem remover eventos de rota." });
    }
    const parsed = eventIdSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_ROUTE_EVENT_ID", message: "Identificador do evento de rota inválido." });
    const deleted = await withTransaction(database, async (client) => {
      const result = await client.query(
        `DELETE FROM public.route_events AS event
         WHERE event.id = $1::uuid
         RETURNING event.id, event.event_date::text, event.event_type, event.event_time::text,
                   event.notes, event.created_by, event.created_at`,
        [parsed.data.eventId],
      );
      const event = result.rows[0];
      if (!event) return false;
      await writeAudit(client, account, "route_events", "DELETE", event.id, event, null);
      return true;
    });
    if (!deleted) return reply.code(404).send({ code: "ROUTE_EVENT_NOT_FOUND", message: "Evento de rota não encontrado." });
    return reply.code(204).send();
  });
};
