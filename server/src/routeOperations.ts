import type { PoolClient } from "pg";
import type { AuthenticatedAccount } from "./routes/auth.js";
import { writeAudit } from "./audit.js";

export type RouteAssignment = {
  assignedToUserId: string;
  visitDate: string;
  assigneeName: string;
  createdBy: string;
  routeName?: string;
};

export const getOrCreateRoute = async (
  client: PoolClient,
  account: AuthenticatedAccount,
  assignment: RouteAssignment,
) => {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::date::text, 0))",
    [assignment.assignedToUserId, assignment.visitDate],
  );
  const matchingRoutes = await client.query<{ id: string }>(
    `SELECT r.id
     FROM public.routes r
     WHERE r.assigned_to_user_id = $1::uuid AND r.date = $2::date
     ORDER BY r.id`,
    [assignment.assignedToUserId, assignment.visitDate],
  );
  if (matchingRoutes.rows.length > 1) return { kind: "ambiguous" as const };
  if (matchingRoutes.rows.length === 1) return { kind: "route" as const, id: matchingRoutes.rows[0].id };

  const inserted = await client.query<{ id: string; data: Record<string, unknown> }>(
    `INSERT INTO public.routes AS r (name, date, assigned_to_user_id, created_by)
     VALUES (
       public.normalize_upper($3::text),
       $2::date, $1::uuid, $4::uuid
     )
     RETURNING id, to_jsonb(r) AS data`,
    [
      assignment.assignedToUserId,
      assignment.visitDate,
      assignment.routeName ?? `Visitas ${assignment.visitDate.split("-").reverse().join("/")} - ${assignment.assigneeName}`,
      assignment.createdBy,
    ],
  );
  const route = inserted.rows[0];
  if (!route) throw new Error(`Route creation returned no row for assignee ${assignment.assignedToUserId} on ${assignment.visitDate}`);
  await writeAudit(client, account, "routes", "INSERT", route.id, null, route.data);
  return { kind: "route" as const, id: route.id };
};

export const lockRoutes = async (client: PoolClient, routeIds: readonly string[]) => {
  const uniqueIds = Array.from(new Set(routeIds)).sort();
  const locked = await client.query<{ id: string }>(
    "SELECT id FROM public.routes WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE",
    [uniqueIds],
  );
  return locked.rows.length === uniqueIds.length;
};

export const ensureRouteStop = async (
  client: PoolClient,
  account: AuthenticatedAccount,
  routeId: string,
  empresaId: string,
) => {
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM public.route_stops
     WHERE route_id = $1::uuid AND empresa_id = $2::uuid
     ORDER BY id
     FOR UPDATE`,
    [routeId, empresaId],
  );
  if (existing.rows.length > 1) return { kind: "ambiguous" as const };
  if (existing.rows.length === 1) return { kind: "stop" as const, id: existing.rows[0].id };

  const countResult = await client.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM public.route_stops WHERE route_id = $1::uuid",
    [routeId],
  );
  const count = Number(countResult.rows[0]?.count);
  if (!Number.isSafeInteger(count) || count >= 2_147_483_647) {
    throw new Error(`Route stop order exceeds integer capacity for route ${routeId}: ${countResult.rows[0]?.count}`);
  }
  const inserted = await client.query<{ id: string; data: Record<string, unknown> }>(
    `INSERT INTO public.route_stops AS s (route_id, empresa_id, stop_order)
     VALUES ($1::uuid, $2::uuid, $3::integer)
     RETURNING id, to_jsonb(s) AS data`,
    [routeId, empresaId, count + 1],
  );
  const stop = inserted.rows[0];
  if (!stop) throw new Error(`Route stop creation returned no row for route ${routeId} and company ${empresaId}`);
  await writeAudit(client, account, "route_stops", "INSERT", stop.id, null, stop.data);
  return { kind: "stop" as const, id: stop.id };
};

export const removeRouteStopIfUnused = async (
  client: PoolClient,
  account: AuthenticatedAccount,
  routeId: string,
  empresaId: string,
) => {
  const deleted = await client.query<{ id: string; data: Record<string, unknown> }>(
    `DELETE FROM public.route_stops AS s
     WHERE s.route_id = $1::uuid
       AND s.empresa_id = $2::uuid
       AND NOT EXISTS (
         SELECT 1 FROM public.visits other_visit
         WHERE other_visit.route_id = s.route_id
           AND other_visit.empresa_id = s.empresa_id
       )
     RETURNING s.id, to_jsonb(s) AS data`,
    [routeId, empresaId],
  );
  for (const stop of deleted.rows) {
    await writeAudit(client, account, "route_stops", "DELETE", stop.id, stop.data, null);
  }
};
