import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { requireAuthenticatedUser } from "./auth.js";

const querySchema = z.object({
  action: z.enum(["all", "INSERT", "UPDATE", "DELETE"]),
  table: z.string().trim().min(1).max(100),
}).strict();

export const registerAuditLogRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/audit-logs", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role)) {
      return reply.code(403).send({ code: "AUDIT_LOGS_FORBIDDEN", message: "Este módulo é restrito a supervisores." });
    }

    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ code: "INVALID_AUDIT_LOG_FILTERS", message: "Os filtros de auditoria são inválidos." });
    }

    const values: unknown[] = [];
    const conditions = ["created_at >= now() - interval '14 days'"];
    if (parsed.data.action !== "all") {
      values.push(parsed.data.action);
      conditions.push(`action = $${values.length}`);
    }
    if (parsed.data.table !== "all") {
      values.push(parsed.data.table);
      conditions.push(`table_name = $${values.length}`);
    }

    const result = await database.query(
      `SELECT id, table_name, action, record_id, user_id, user_name, old_data, new_data, created_at
       FROM public.audit_logs
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC
       LIMIT 200`,
      values,
    );
    return reply.send({ rows: result.rows });
  });
};
