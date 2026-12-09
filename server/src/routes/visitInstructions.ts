import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const paramsSchema = z.object({ visitId: z.string().uuid() }).strict();
const bodySchema = z.object({ instructions: z.string().nullable() }).strict();

export const registerVisitInstructionRoutes = (app: FastifyInstance, database: Pool) => {
  app.patch("/api/visits/:visitId/instructions", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role)) {
      return reply.code(403).send({ code: "VISIT_INSTRUCTIONS_FORBIDDEN", message: "Apenas supervisores podem alterar as instruções da visita." });
    }

    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "INVALID_VISIT_ID", message: "Identificador da visita inválido." });
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_VISIT_INSTRUCTIONS",
        message: "O conteúdo das instruções é inválido.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const result = await withTransaction(database, async (client) => {
      const selected = await client.query<{ instructions: string | null; data: Record<string, unknown> }>(
        `SELECT instructions, to_jsonb(v) AS data
         FROM public.visits v WHERE id = $1::uuid FOR UPDATE`,
        [params.data.visitId],
      );
      const previous = selected.rows[0];
      if (!previous) return { kind: "not-found" as const };
      if (previous.instructions === parsed.data.instructions) {
        return { kind: "saved" as const, instructions: previous.instructions };
      }

      const updated = await client.query<{ data: Record<string, unknown>; instructions: string | null }>(
        `UPDATE public.visits AS v
         SET instructions = $2, updated_at = now()
         WHERE v.id = $1::uuid
         RETURNING v.instructions, to_jsonb(v) AS data`,
        [params.data.visitId, parsed.data.instructions],
      );
      const next = updated.rows[0];
      if (!next) throw new Error(`Locked visit disappeared before instruction update: ${params.data.visitId}`);
      await writeAudit(client, account, "visits", "UPDATE", params.data.visitId, previous.data, next.data);
      return { kind: "saved" as const, instructions: next.instructions };
    });

    if (result.kind === "not-found") return reply.code(404).send({ code: "VISIT_NOT_FOUND", message: "Visita não encontrada." });
    return reply.send({ data: { instructions: result.instructions } });
  });
};
