import Fastify from "fastify";
import type { Pool } from "pg";
import cookie from "@fastify/cookie";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerEmpresaRoutes } from "./routes/empresas.js";
import { registerRouteRoutes } from "./routes/routes.js";
import { registerVisitRoutes } from "./routes/visits.js";
import { registerAcceptanceRoutes } from "./routes/aceiteDigital.js";
import { registerVisitSchedulingRoutes } from "./routes/visitScheduling.js";
import { registerVisitAssignmentRoutes } from "./routes/visitAssignments.js";
import { registerVisitDeletionRoutes } from "./routes/visitDeletion.js";
import { registerVisitInstructionRoutes } from "./routes/visitInstructions.js";
import { registerRouteStopOrderRoutes } from "./routes/routeStopOrder.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { registerAgendaVisitGenerationRoutes } from "./routes/agendaVisitGeneration.js";
import { registerAgendaVisitScheduleRoutes } from "./routes/agendaVisitSchedule.js";
import { registerRouteActionRoutes } from "./routes/routeActions.js";
import { registerVendorRouteReleaseRoutes } from "./routes/vendorRouteReleases.js";
import { registerRouteEventRoutes } from "./routes/routeEvents.js";
import { registerAgendaVisitReadRoutes } from "./routes/agendaVisitReads.js";
import { registerAgendaCompanyRoutes } from "./routes/agendaCompanies.js";
import { registerAgendaKpiImportRoutes } from "./routes/agendaKpiImports.js";
import { registerSupervisorVisitReadRoutes } from "./routes/supervisorVisitReads.js";
import { registerEmpresaUpdateRoutes } from "./routes/empresaUpdates.js";
import { registerEmpresaRecordUpdateRoutes } from "./routes/empresaRecordUpdates.js";
import { registerEmpresaCreationRoutes } from "./routes/empresaCreation.js";
import { registerEmpresaImportRoutes } from "./routes/empresaImport.js";
import { registerEmpresaArchiveRoutes } from "./routes/empresaArchive.js";
import { registerSystemNewsRoutes } from "./routes/systemNews.js";
import { registerAuditLogRoutes } from "./routes/auditLogs.js";
import { registerSettingsUserRoutes } from "./routes/settingsUsers.js";
import { registerOdontoartErpRoutes, requireOdontoartToken } from "./routes/odontoartErp.js";
import { registerFilaRoutes } from "./routes/fila.js";
import { registerErpSyncRoutes } from "./routes/erpSync.js";
import { registerKpiSyncRoutes } from "./routes/kpiSync.js";

export const createApp = (database: Pool) => {
  const odontoartToken = requireOdontoartToken(process.env.ODONTOART_TOKEN);
  const app = Fastify({
    logger: {
      level: "info",
      redact: ["req.headers.authorization", "req.headers.cookie"],
    },
  });

  app.addHook("onRequest", async (request, reply) => {
    if (request.url.startsWith("/api/")) {
      reply.header("Cache-Control", "private, no-store");
    }
  });
  app.register(cookie);
  registerAuthRoutes(app, database);
  registerEmpresaRoutes(app, database);
  registerEmpresaCreationRoutes(app, database, odontoartToken);
  registerEmpresaImportRoutes(app, database, odontoartToken);
  registerEmpresaArchiveRoutes(app, database);
  registerRouteRoutes(app, database);
  registerVisitRoutes(app, database);
  registerAcceptanceRoutes(app, database);
  registerVisitSchedulingRoutes(app, database);
  registerVisitAssignmentRoutes(app, database);
  registerVisitDeletionRoutes(app, database);
  registerVisitInstructionRoutes(app, database);
  registerRouteStopOrderRoutes(app, database);
  registerDashboardRoutes(app, database);
  registerAgendaVisitGenerationRoutes(app, database);
  registerAgendaVisitScheduleRoutes(app, database);
  registerRouteActionRoutes(app, database);
  registerVendorRouteReleaseRoutes(app, database);
  registerRouteEventRoutes(app, database);
  registerAgendaVisitReadRoutes(app, database);
  registerAgendaCompanyRoutes(app, database);
  registerAgendaKpiImportRoutes(app, database);
  registerSupervisorVisitReadRoutes(app, database);
  registerEmpresaUpdateRoutes(app, database);
  registerEmpresaRecordUpdateRoutes(app, database);
  registerSystemNewsRoutes(app, database);
  registerAuditLogRoutes(app, database);
  registerSettingsUserRoutes(app, database);
  registerOdontoartErpRoutes(app, database, odontoartToken);
  registerFilaRoutes(app, database, odontoartToken);
  registerErpSyncRoutes(app, database, odontoartToken);
  registerKpiSyncRoutes(app, database);
  registerHealthRoutes(app, database);
  return app;
};
