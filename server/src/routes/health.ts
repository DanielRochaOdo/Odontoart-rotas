import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

export const registerHealthRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/health/live", async () => ({ status: "ok" }));

  app.get("/health/ready", async (request, reply) => {
    try {
      await database.query("select 1");
      return { status: "ok", database: "ok" };
    } catch (error) {
      request.log.error({ err: error }, "PostgreSQL readiness check failed");
      return reply.status(503).send({
        status: "not_ready",
        dependency: "postgres",
        request_id: request.id,
      });
    }
  });
};
