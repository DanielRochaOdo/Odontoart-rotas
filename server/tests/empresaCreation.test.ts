import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { env } from "node:process";
import { mock, test } from "node:test";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import type { Pool } from "pg";

// Isolated configuration: these tests never connect to a database or the ERP.
Object.assign(env, {
  DB_HOST: "localhost", DB_PORT: "5432", DB_NAME: "test", DB_USER: "test",
  DB_PASSWORD: "test", DB_RUNTIME_ROLE: "app_runtime", HOST: "localhost",
  PORT: "3000", PG_POOL_MAX: "1", APP_ORIGIN: "http://localhost:3000",
  AUTH_COOKIE_SECURE: "false", AUTH_SESSION_TTL_SECONDS: "1800",
});

const { registerEmpresaCreationRoutes } = await import("../src/routes/empresaCreation.js");
const accountId = "00000000-0000-4000-8000-000000000001";
const company = { id: "00000000-0000-4000-8000-000000000002", empresa: "Empresa teste", situacao: "Ativo" };
const headers = { origin: env.APP_ORIGIN, cookie: "odontoart_session=test-session" };
const payload = { empresa: company.empresa, situacao: company.situacao };

const setup = async (role: string, inactive = false) => {
  const writes: string[] = [];
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT") {
        writes.push(sql);
        return { rows: [] };
      }
      if (sql.startsWith("INSERT INTO public.empresas")) {
        assert.equal(values?.[10], company.empresa);
        writes.push("empresa");
        return { rows: [{ data: company }] };
      }
      if (sql.startsWith("INSERT INTO public.audit_logs")) {
        assert.deepEqual(values, ["empresas", "INSERT", company.id, accountId, "Conta teste", null, company]);
        writes.push("audit");
        return { rows: [] };
      }
      throw new Error(`Unexpected database query: ${sql}`);
    },
    release: mock.fn(),
  };
  const database = {
    query: mock.fn(async (sql: string, values: unknown[]) => {
      assert.match(sql, /FROM app_sessions/);
      assert.deepEqual(values, [createHash("sha256").update("test-session").digest("hex")]);
      return { rows: [{ id: accountId, profile_id: accountId, display_name: "Conta teste", role, is_inactive: inactive }] };
    }),
    connect: mock.fn(async () => client),
  };
  const app = Fastify();
  await app.register(cookie);
  registerEmpresaCreationRoutes(app, database as unknown as Pool, "unused-test-token");
  return { app, database, client, writes };
};

for (const role of ["ASSISTENTE", "SUPERVISOR", "ADMIN"]) {
  test(`${role} can create a company with its audit record`, async (t) => {
    const { app, writes, client } = await setup(role);
    t.after(() => app.close());

    const response = await app.inject({ method: "POST", url: "/api/empresas", headers, payload });

    assert.equal(response.statusCode, 201, response.body);
    assert.deepEqual(response.json(), { data: company, queue_registration: { registered: false, reason: "NO_CODE" } });
    assert.deepEqual(writes, ["BEGIN", "empresa", "audit", "COMMIT"]);
    assert.equal(client.release.mock.callCount(), 1);
  });
}

for (const role of ["VENDEDOR", "UNKNOWN"]) {
  test(`${role} cannot create a company`, async (t) => {
    const { app, database, writes } = await setup(role);
    t.after(() => app.close());

    const response = await app.inject({ method: "POST", url: "/api/empresas", headers, payload });

    assert.equal(response.statusCode, 403, response.body);
    assert.equal(response.json().code, "EMPRESA_CREATE_FORBIDDEN");
    assert.equal(database.connect.mock.callCount(), 0);
    assert.deepEqual(writes, []);
  });
}

for (const scenario of [
  { name: "missing session", headers: { origin: headers.origin }, inactive: false, status: 401, code: "AUTHENTICATION_REQUIRED" },
  { name: "foreign origin", headers: { ...headers, origin: "https://example.invalid" }, inactive: false, status: 403, code: "ORIGIN_REJECTED" },
  { name: "inactive assistant", headers, inactive: true, status: 403, code: "ACCOUNT_INACTIVE" },
]) {
  test(`creation rejects ${scenario.name}`, async (t) => {
    const { app, database, writes } = await setup("ASSISTENTE", scenario.inactive);
    t.after(() => app.close());

    const response = await app.inject({ method: "POST", url: "/api/empresas", headers: scenario.headers, payload });

    assert.equal(response.statusCode, scenario.status, response.body);
    assert.equal(response.json().code, scenario.code);
    assert.equal(database.connect.mock.callCount(), 0);
    assert.deepEqual(writes, []);
  });
}

test("assistant submissions still require valid company data", async (t) => {
  const { app, database } = await setup("ASSISTENTE");
  t.after(() => app.close());

  const response = await app.inject({ method: "POST", url: "/api/empresas", headers, payload: { empresa: 123 } });

  assert.equal(response.statusCode, 400, response.body);
  assert.equal(response.json().code, "INVALID_EMPRESA_CREATE");
  assert.equal(database.connect.mock.callCount(), 0);
});
