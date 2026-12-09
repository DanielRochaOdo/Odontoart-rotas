import assert from "node:assert/strict";
import { env } from "node:process";
import { test } from "node:test";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import type { Pool } from "pg";

Object.assign(env, {
  DB_HOST: "localhost", DB_PORT: "5432", DB_NAME: "test", DB_USER: "test",
  DB_PASSWORD: "test", DB_RUNTIME_ROLE: "app_runtime", HOST: "localhost",
  PORT: "3000", PG_POOL_MAX: "1", APP_ORIGIN: "http://localhost:3000",
  AUTH_COOKIE_SECURE: "false", AUTH_SESSION_TTL_SECONDS: "1800",
});
const { registerErpSyncRoutes } = await import("../src/routes/erpSync.js");
const { registerSettingsUserRoutes } = await import("../src/routes/settingsUsers.js");
const { registerAuditLogRoutes } = await import("../src/routes/auditLogs.js");
const { registerVisitInstructionRoutes } = await import("../src/routes/visitInstructions.js");
const { registerAgendaVisitGenerationRoutes } = await import("../src/routes/agendaVisitGeneration.js");
const { registerEmpresaRecordUpdateRoutes } = await import("../src/routes/empresaRecordUpdates.js");
const id = "00000000-0000-4000-8000-000000000001";
const headers = { origin: env.APP_ORIGIN, cookie: "odontoart_session=test" };

const setup = async (role: string, inactive = false) => {
  const writes: string[] = [];
  const client = {
    query: async (sql: string) => {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      if (sql.includes("FROM public.profiles WHERE id")) return { rows: [{ user_id: id, role: "ADMIN" }] };
      if (sql.includes("INSERT INTO public.erp_sync_manual_logs")) { writes.push("audit"); return { rows: [] }; }
      throw new Error(`Unexpected transaction query: ${sql}`);
    },
    release: () => undefined,
  };
  const database = {
    query: async (sql: string) => {
      if (sql.includes("FROM app_sessions")) return { rows: [{ id, profile_id: id, role, email: "test@example.invalid", is_inactive: inactive }] };
      if (sql.includes("INSERT INTO public.erp_sync_manual_logs")) { writes.push("denied-audit"); return { rows: [] }; }
      if (sql.includes("AS unique_codes")) return { rows: [{ unique_codes: 1, linked_companies: 2, companies_without_code: 1 }] };
      if (sql.includes("FROM public.erp_sync_runs r")) return { rows: [] };
      if (sql.includes("FROM public.audit_logs") || sql.includes("FROM public.profiles p")) return { rows: [] };
      throw new Error(`Unexpected query: ${sql}`);
    },
    connect: async () => client,
  } as unknown as Pool;
  const app = Fastify();
  await app.register(cookie);
  registerErpSyncRoutes(app, database);
  registerSettingsUserRoutes(app, database);
  registerAuditLogRoutes(app, database);
  registerVisitInstructionRoutes(app, database);
  registerAgendaVisitGenerationRoutes(app, database);
  registerEmpresaRecordUpdateRoutes(app, database);
  return { app, writes };
};

const syncRequests = [
  { method: "GET" as const, url: "/api/erp-sync/overview" },
  { method: "GET" as const, url: "/api/erp-sync/runs" },
  { method: "GET" as const, url: `/api/erp-sync/runs/${id}` },
  { method: "GET" as const, url: `/api/erp-sync/runs/${id}/items` },
  { method: "GET" as const, url: `/api/erp-sync/runs/${id}/items/${id}` },
  { method: "POST" as const, url: "/api/erp-sync/runs", payload: { mode: "all" } },
];
for (const role of ["SUPERVISOR", "ASSISTENTE", "VENDEDOR", "UNKNOWN"]) {
  test(`${role} cannot access any Sync API`, async (t) => {
    const { app, writes } = await setup(role); t.after(() => app.close());
    for (const request of syncRequests) {
      const response = await app.inject({ ...request, headers });
      assert.equal(response.statusCode, 403, response.body);
      assert.equal(response.json().code, "ERP_SYNC_FORBIDDEN");
    }
    assert.deepEqual(writes, Array(syncRequests.length).fill("denied-audit"));
  });
}

test("ADMIN opens Sync using only the authenticated session", async (t) => {
  const { app, writes } = await setup("ADMIN"); t.after(() => app.close());
  const response = await app.inject({ method: "GET", url: "/api/erp-sync/overview", headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().scope.unique_codes, 1);
  assert.equal(response.json().latest, null);
  assert.deepEqual(writes, []);
});

test("Removed password and browser-wave endpoints are unavailable", async (t) => {
  const { app } = await setup("ADMIN"); t.after(() => app.close());
  for (const endpoint of ["unlock", "lock", "execute-wave", "preview"]) {
    const response = await app.inject({ method: "POST", url: `/api/erp-sync/${endpoint}`, headers, payload: {} });
    assert.equal(response.statusCode, 404, response.body);
  }
});

test("ADMIN start rejects foreign origins and invalid payloads", async (t) => {
  const { app } = await setup("ADMIN"); t.after(() => app.close());
  const foreign = await app.inject({ method: "POST", url: "/api/erp-sync/runs", headers: { ...headers, origin: "https://other.invalid" }, payload: { mode: "all" } });
  assert.equal(foreign.statusCode, 403);
  assert.equal(foreign.json().code, "ORIGIN_REJECTED");
  const invalid = await app.inject({ method: "POST", url: "/api/erp-sync/runs", headers, payload: { mode: "all", unlock_token: id } });
  assert.equal(invalid.statusCode, 400);
});

for (const role of ["ADMIN", "SUPERVISOR", "ASSISTENTE"]) {
  test(`${role} cannot create ADMIN or modify a role through user APIs`, async (t) => {
    const { app, writes } = await setup(role); t.after(() => app.close());
    const create = await app.inject({ method: "POST", url: "/api/settings/users", headers,
      payload: { role: "ADMIN", display_name: "New admin", email: "new@example.invalid", password: "test-password" } });
    assert.equal(create.statusCode, 400, create.body);
    const update = await app.inject({ method: "PATCH", url: `/api/settings/profiles/${id}`, headers,
      payload: { role: "ADMIN", display_name: "New admin", nome: null, supervisor_id: null, vendedor_id: null } });
    assert.equal(update.statusCode, 400, update.body);
    assert.deepEqual(writes, []);
  });
}

for (const role of ["SUPERVISOR", "ASSISTENTE"]) {
  test(`${role} cannot take over an ADMIN account by changing credentials`, async (t) => {
    const { app, writes } = await setup(role); t.after(() => app.close());
    const response = await app.inject({ method: "PATCH", url: `/api/settings/profiles/${id}`, headers,
      payload: { display_name: "Admin", nome: null, supervisor_id: null, vendedor_id: null, email: "other@example.invalid" } });
    assert.equal(response.statusCode, 403, response.body);
    assert.equal(response.json().code, "ADMIN_PROFILE_PROTECTED");
    assert.deepEqual(writes, []);
  });
}

test("ADMIN inherits supervisor APIs including logs, companies, visits and settings", async (t) => {
  const { app } = await setup("ADMIN"); t.after(() => app.close());
  for (const url of ["/api/audit-logs?action=all&table=all", "/api/settings/profiles"]) {
    const response = await app.inject({ method: "GET", url, headers });
    assert.equal(response.statusCode, 200, response.body);
  }
  // Invalid bodies reach validation after the supervisor authorization checks.
  for (const url of [`/api/visits/${id}/instructions`, "/api/empresas/invalid-id/record"]) {
    const response = await app.inject({ method: "PATCH", url, headers, payload: {} });
    assert.equal(response.statusCode, 400, response.body);
  }
  const generation = await app.inject({ method: "POST", url: "/api/agenda/visits/generate", headers, payload: {} });
  assert.equal(generation.statusCode, 400, generation.body);
});

test("Inactive ADMIN and requests without a session remain blocked", async (t) => {
  const { app } = await setup("ADMIN", true); t.after(() => app.close());
  const inactive = await app.inject({ method: "POST", url: "/api/erp-sync/runs", headers, payload: { mode: "all" } });
  assert.equal(inactive.statusCode, 403);
  assert.equal(inactive.json().code, "ACCOUNT_INACTIVE");
  const anonymous = await app.inject({ method: "POST", url: "/api/erp-sync/runs", headers: { origin: headers.origin }, payload: {} });
  assert.equal(anonymous.statusCode, 401);
});
