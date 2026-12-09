import { hasSupervisorAccess } from "../roles.js";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { writeAudit } from "../audit.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";
import { z } from "zod";

const paramsSchema = z.object({ id: z.uuid() }).strict();
const bodySchema = z.object({ confirmation_password: z.string().min(1).max(1024).optional() }).strict();

export const registerEmpresaArchiveRoutes = (app: FastifyInstance, database: Pool) => {
  app.delete("/api/empresas/:id", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;

    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role)) {
      return reply.code(403).send({ code: "EMPRESA_ARCHIVE_FORBIDDEN", message: "Apenas supervisores podem arquivar empresas." });
    }

    const parsedParams = paramsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({ code: "INVALID_EMPRESA_ID", message: "Identificador da empresa inválido." });
    }
    const parsedBody = bodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({ code: "INVALID_EMPRESA_ARCHIVE_REQUEST", message: "A confirmação de arquivamento é inválida." });
    }

    const confirmationPassword = parsedBody.data.confirmation_password;
    if (confirmationPassword !== undefined) {
      const credential = await database.query<{ password_hash: string }>(
        "SELECT password_hash FROM public.app_users WHERE id = $1::uuid",
        [account.id],
      );
      const passwordHash = credential.rows[0]?.password_hash;
      if (!passwordHash || !(await bcrypt.compare(confirmationPassword, passwordHash))) {
        return reply.code(401).send({ code: "INVALID_CONFIRMATION_PASSWORD", message: "Senha inválida." });
      }
    }

    const archived = await withTransaction(database, async (client) => {
      const current = await client.query<{ data: Record<string, unknown> }>(
        `SELECT to_jsonb(e) AS data
         FROM public.empresas e
         WHERE e.id = $1::uuid AND e.deleted_at IS NULL
         FOR UPDATE`,
        [parsedParams.data.id],
      );
      const previous = current.rows[0]?.data;
      if (!previous) return null;

      const result = await client.query<{ data: Record<string, unknown> }>(
        `UPDATE public.empresas
         SET deleted_at = now(), updated_at = now()
         WHERE id = $1::uuid AND deleted_at IS NULL
         RETURNING to_jsonb(empresas) AS data`,
        [parsedParams.data.id],
      );
      const next = result.rows[0]?.data;
      if (!next) throw new Error(`Company ${parsedParams.data.id} disappeared while its archive lock was held`);

      await writeAudit(client, account, "empresas", "UPDATE", parsedParams.data.id, previous, next);
      return next;
    });

    if (!archived) {
      return reply.code(404).send({ code: "EMPRESA_NOT_FOUND", message: "Empresa não encontrada ou já arquivada." });
    }
    return reply.send({ data: archived });
  });
};
