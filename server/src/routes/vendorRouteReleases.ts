import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const releaseQuerySchema = z.object({
  releaseDates: z.string().min(10).max(1_200).transform((value) => value.split(",")),
}).strict().superRefine((value, context) => {
  if (value.releaseDates.length === 0 || value.releaseDates.length > 100) {
    context.addIssue({ code: "custom", path: ["releaseDates"], message: "Provide between 1 and 100 release dates." });
    return;
  }
  value.releaseDates.forEach((date, index) => {
    if (!z.iso.date().safeParse(date).success) {
      context.addIssue({ code: "custom", path: ["releaseDates", index], message: "Release date must be a calendar date." });
    }
  });
  if (new Set(value.releaseDates).size !== value.releaseDates.length) {
    context.addIssue({ code: "custom", path: ["releaseDates"], message: "Release dates must be unique." });
  }
});
const releaseBodySchema = z.object({
  vendor_user_id: z.string().uuid(),
  release_date: z.iso.date(),
}).strict();
const releaseParamsSchema = z.object({
  vendorUserId: z.string().uuid(),
  releaseDate: z.iso.date(),
}).strict();
const canManage = (role: string) => hasSupervisorAccess(role) || role === "ASSISTENTE";

export const registerVendorRouteReleaseRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/vendor-route-releases", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManage(account.role) && account.role !== "VENDEDOR") {
      return reply.code(403).send({ code: "VENDOR_ROUTE_RELEASE_READ_FORBIDDEN", message: "Perfil sem acesso às liberações de rota." });
    }
    const parsed = releaseQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_VENDOR_ROUTE_RELEASE_QUERY",
        message: "Informe datas válidas para consultar as liberações de rota.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const result = await database.query(
      `SELECT vendor_user_id, release_date::text AS release_date
       FROM public.vendor_next_route_releases
       WHERE release_date = ANY($1::date[])
         AND ($2::boolean OR vendor_user_id = $3::uuid)
       ORDER BY release_date, vendor_user_id`,
      [parsed.data.releaseDates, canManage(account.role), account.id],
    );
    return reply.send({ data: result.rows });
  });

  app.post("/api/vendor-route-releases", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManage(account.role)) {
      return reply.code(403).send({ code: "VENDOR_ROUTE_RELEASE_WRITE_FORBIDDEN", message: "Apenas supervisores e assistentes podem liberar rotas." });
    }
    const parsed = releaseBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_VENDOR_ROUTE_RELEASE",
        message: "Os dados da liberação de rota são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const result = await withTransaction(database, async (client) => {
      const vendor = await client.query(
        `SELECT user_id FROM public.profiles
         WHERE user_id = $1::uuid AND role = 'VENDEDOR' AND is_inactive = false`,
        [parsed.data.vendor_user_id],
      );
      if (vendor.rowCount !== 1) return { kind: "vendor-not-found" as const };

      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::date::text, 0))",
        [parsed.data.vendor_user_id, parsed.data.release_date],
      );
      const previousResult = await client.query<{ data: Record<string, unknown> }>(
        `SELECT to_jsonb(release_row) AS data
         FROM public.vendor_next_route_releases release_row
         WHERE release_row.vendor_user_id = $1::uuid AND release_row.release_date = $2::date
         FOR UPDATE`,
        [parsed.data.vendor_user_id, parsed.data.release_date],
      );
      const previous = previousResult.rows[0]?.data ?? null;
      if (previous?.released_by_user_id === account.id) return { kind: "released" as const, data: previous };

      const saved = previous === null
        ? await client.query<{ data: Record<string, unknown> }>(
            `INSERT INTO public.vendor_next_route_releases AS release_row
               (vendor_user_id, release_date, released_by_user_id)
             VALUES ($1::uuid, $2::date, $3::uuid)
             RETURNING to_jsonb(release_row) AS data`,
            [parsed.data.vendor_user_id, parsed.data.release_date, account.id],
          )
        : await client.query<{ data: Record<string, unknown> }>(
            `UPDATE public.vendor_next_route_releases AS release_row
             SET released_by_user_id = $3::uuid
             WHERE release_row.vendor_user_id = $1::uuid AND release_row.release_date = $2::date
             RETURNING to_jsonb(release_row) AS data`,
            [parsed.data.vendor_user_id, parsed.data.release_date, account.id],
          );
      const next = saved.rows[0]?.data;
      if (!next) throw new Error("Vendor route release write returned no row");
      await writeAudit(
        client,
        account,
        "vendor_next_route_releases",
        previous === null ? "INSERT" : "UPDATE",
        String(next.id),
        previous,
        next,
      );
      return { kind: "released" as const, data: next };
    });

    if (result.kind === "vendor-not-found") {
      return reply.code(404).send({ code: "VENDOR_PROFILE_NOT_FOUND", message: "O perfil de vendedor não existe ou está inativo." });
    }
    return reply.send({ data: result.data });
  });

  app.delete("/api/vendor-route-releases/:vendorUserId/:releaseDate", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!canManage(account.role)) {
      return reply.code(403).send({ code: "VENDOR_ROUTE_RELEASE_WRITE_FORBIDDEN", message: "Apenas supervisores e assistentes podem revogar liberações de rota." });
    }
    const params = releaseParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ code: "INVALID_VENDOR_ROUTE_RELEASE_ID", message: "Os dados da liberação de rota são inválidos." });
    }

    const deleted = await withTransaction(database, async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::date::text, 0))",
        [params.data.vendorUserId, params.data.releaseDate],
      );
      const previous = await client.query<{ id: string; data: Record<string, unknown> }>(
        `DELETE FROM public.vendor_next_route_releases AS release_row
         WHERE release_row.vendor_user_id = $1::uuid AND release_row.release_date = $2::date
         RETURNING release_row.id, to_jsonb(release_row) AS data`,
        [params.data.vendorUserId, params.data.releaseDate],
      );
      const row = previous.rows[0];
      if (!row) return false;
      await writeAudit(client, account, "vendor_next_route_releases", "DELETE", row.id, row.data, null);
      return true;
    });

    if (!deleted) return reply.code(404).send({ code: "VENDOR_ROUTE_RELEASE_NOT_FOUND", message: "A liberação de rota não foi encontrada." });
    return reply.code(204).send();
  });
};
