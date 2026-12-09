import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withTransaction } from "../transaction.js";
import { lockRoutes, removeRouteStopIfUnused } from "../routeOperations.js";
import { writeAudit } from "../audit.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";
import { z } from "zod";

const paramsSchema = z.object({ visitId: z.string().uuid() }).strict();

export const registerVisitDeletionRoutes = (app: FastifyInstance, database: Pool) => {
  app.delete("/api/visits/:visitId", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "VISIT_DELETE_FORBIDDEN", message: "Apenas supervisores e assistentes podem remover visitas." });
    }

    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "INVALID_VISIT_ID", message: "Identificador da visita inválido." });

    const result = await withTransaction(database, async (client) => {
      const selected = await client.query<{
        data: Record<string, unknown>;
        empresa_id: string | null;
        route_id: string | null;
      }>(
        `SELECT to_jsonb(v) AS data, v.empresa_id, v.route_id
         FROM public.visits v WHERE v.id = $1::uuid FOR UPDATE`,
        [params.data.visitId],
      );
      const visit = selected.rows[0];
      if (!visit) return { kind: "not-found" as const };

      let previousCompany: Record<string, unknown> | null = null;
      if (visit.empresa_id) {
        const company = await client.query<{ data: Record<string, unknown> }>(
          "SELECT to_jsonb(e) AS data FROM public.empresas e WHERE e.id = $1::uuid FOR UPDATE",
          [visit.empresa_id],
        );
        if (!company.rows[0]) {
          throw new Error(`Visit ${params.data.visitId} references missing canonical company ${visit.empresa_id}`);
        }
        previousCompany = company.rows[0].data;
      }

      if (visit.route_id && !await lockRoutes(client, [visit.route_id])) {
        throw new Error(`Visit ${params.data.visitId} references missing route ${visit.route_id}`);
      }

      // The visit row is locked above; all application writers lock it before changing these links.
      const supervisorLinks = await client.query<{
        supervisor_user_id: string;
        data: Record<string, unknown>;
      }>(
        `SELECT supervisor_user_id, to_jsonb(link) AS data
         FROM public.visit_supervisors link
         WHERE visit_id = $1::uuid ORDER BY supervisor_user_id`,
        [params.data.visitId],
      );
      const supervisorRegister = await client.query<{ data: Record<string, unknown> }>(
        `SELECT to_jsonb(register_row) AS data
         FROM public.visit_supervisor_register register_row
         WHERE visit_id = $1::uuid FOR UPDATE`,
        [params.data.visitId],
      );

      const deleted = await client.query<{ data: Record<string, unknown> }>(
        `DELETE FROM public.visits v WHERE v.id = $1::uuid RETURNING to_jsonb(v) AS data`,
        [params.data.visitId],
      );
      const deletedVisit = deleted.rows[0]?.data;
      if (!deletedVisit) throw new Error(`Locked visit disappeared before deletion: ${params.data.visitId}`);
      await writeAudit(client, account, "visits", "DELETE", params.data.visitId, deletedVisit, null);

      for (const link of supervisorLinks.rows) {
        await writeAudit(
          client,
          account,
          "visit_supervisors",
          "DELETE",
          `${params.data.visitId}:${link.supervisor_user_id}`,
          link.data,
          null,
        );
      }
      const oldRegister = supervisorRegister.rows[0]?.data;
      if (oldRegister) {
        await writeAudit(client, account, "visit_supervisor_register", "DELETE", params.data.visitId, oldRegister, null);
      }

      if (visit.route_id && visit.empresa_id) {
        await removeRouteStopIfUnused(client, account, visit.route_id, visit.empresa_id);
      }

      if (visit.empresa_id) {
        const remainingVisits = await client.query<{ exists: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM public.visits WHERE empresa_id = $1::uuid) AS exists",
          [visit.empresa_id],
        );
        if (!remainingVisits.rows[0]) throw new Error(`Remaining visit check returned no row for company ${visit.empresa_id}`);
        if (!remainingVisits.rows[0].exists) {
          const company = await client.query<{ data: Record<string, unknown> }>(
            `UPDATE public.empresas AS e
             SET visit_generated_at = NULL, updated_at = now()
             WHERE e.id = $1::uuid AND e.visit_generated_at IS NOT NULL
             RETURNING to_jsonb(e) AS data`,
            [visit.empresa_id],
          );
          const updatedCompany = company.rows[0]?.data;
          if (updatedCompany && previousCompany) {
            await writeAudit(client, account, "empresas", "UPDATE", visit.empresa_id, previousCompany, updatedCompany);
          }
        }
      }

      return { kind: "deleted" as const };
    });

    if (result.kind === "not-found") return reply.code(404).send({ code: "VISIT_NOT_FOUND", message: "Visita não encontrada." });
    return reply.code(204).send();
  });
};
