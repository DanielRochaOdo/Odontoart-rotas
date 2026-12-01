import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { fetchOdontoartCompany, OdontoartErpError } from "../odontoartErpClient.js";
import { requireAuthenticatedUser } from "./auth.js";

const querySchema = z.object({
  empresaId: z.string().trim().min(1).max(100),
}).strict();
export const registerOdontoartErpRoutes = (app: FastifyInstance, database: Pool, token: string) => {
  app.get("/api/erp/empresa", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_ERP_COMPANY_QUERY",
        message: "Informe um código de empresa válido para consultar o ERP.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    let payload: unknown;
    try {
      payload = await fetchOdontoartCompany(token, parsed.data.empresaId);
    } catch (error) {
      request.log.error({ err: error, empresaId: parsed.data.empresaId }, "Odontoart ERP request failed");
      if (!(error instanceof OdontoartErpError)) throw error;
      return reply.code(error.status).send({
        code: error.code,
        message: error.message,
        details: error.upstreamStatus ? { upstream_status: error.upstreamStatus } : undefined,
      });
    }
    return reply.send({ payload });
  });
};

export const requireOdontoartToken = (rawToken: string | undefined) => {
  const parsed = z.string().trim().min(1).safeParse(rawToken);
  if (!parsed.success) throw new Error("ODONTOART_TOKEN must be configured for the native API process");
  return parsed.data;
};
