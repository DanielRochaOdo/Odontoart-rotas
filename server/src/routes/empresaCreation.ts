import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { persistEmpresa, queueCandidateFor } from "../empresaPersistence.js";
import { fetchOdontoartCompany, OdontoartErpError } from "../odontoartErpClient.js";
import { withTransaction } from "../transaction.js";
import { empresaCreateSchema } from "../schemas/empresaCreate.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

export const registerEmpresaCreationRoutes = (app: FastifyInstance, database: Pool, erpToken: string) => {
  app.post("/api/empresas", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({ code: "EMPRESA_CREATE_FORBIDDEN", message: "Apenas supervisores e assistentes podem cadastrar empresas." });
    }

    const parsed = empresaCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_EMPRESA_CREATE",
        message: "Os dados da empresa são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const company = parsed.data;
    const code = company.codigo?.trim() || null;
    let erpPayload: unknown = null;
    if (code) {
      try {
        erpPayload = await fetchOdontoartCompany(erpToken, code);
      } catch (error) {
        request.log.error({ err: error, empresaId: code }, "Odontoart ERP lookup failed during company creation");
        if (!(error instanceof OdontoartErpError)) throw error;
        return reply.code(error.status).send({
          code: error.code,
          message: error.message,
          details: error.upstreamStatus ? { upstream_status: error.upstreamStatus } : undefined,
        });
      }
    }

    const queueCandidate = queueCandidateFor(code, erpPayload);
    const result = await withTransaction(database, (client) =>
      persistEmpresa(client, account, company, queueCandidate),
    );

    if (result.kind === "duplicate") {
      return reply.code(409).send({
        code: "EMPRESA_DUPLICATE",
        message: "Já existe uma empresa com a mesma chave de identificação.",
      });
    }
    return reply.code(201).send({ data: result.data, queue_registration: result.queueRegistration });
  });
};

