import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { env } from "node:process";
import { test } from "node:test";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";

Object.assign(env, {
  DB_HOST: "localhost", DB_PORT: "5432", DB_NAME: "test", DB_USER: "test",
  DB_PASSWORD: "test", DB_RUNTIME_ROLE: "app_runtime", HOST: "localhost",
  PORT: "3000", PG_POOL_MAX: "1", APP_ORIGIN: "http://localhost:3000",
  AUTH_COOKIE_SECURE: "false", AUTH_SESSION_TTL_SECONDS: "1800",
});
const { registerAgendaCompanyRoutes } = await import("../src/routes/agendaCompanies.js");
const id = "00000000-0000-4000-8000-000000000001";
const groups = Array.from({ length: 532 }, (_, index) => `GRUPO ${index + 1}`);
const payload = () => ({
  pageIndex: 0,
  pageSize: 25,
  filters: { columns: { grupo: groups, cidade: ["FORTALEZA"] } } as {
    global?: string;
    columns: Record<string, string[]>;
    ranges?: { vidas_ultima_visita: { from: string; to: string } };
  },
  supervisorNames: [] as string[],
  supervisorFlagValues: [] as string[],
  latestVisitBounds: { from: null as string | null, to: null as string | null, invert: false, active: false },
});

test("Agenda accepts large selections and paginates the actual PostgreSQL result", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  for (const name of ["001_initial_schema.sql", "003_active_business_records.sql", "013_erp_sync_unlock_sessions.sql", "019_admin_role.sql"]) {
    await pg.exec(await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  }
  await pg.exec(`
    INSERT INTO app_users(id, email, password_hash, created_at)
    VALUES ('${id}', 'agenda@example.invalid', 'unused', now());
    INSERT INTO profiles(user_id, role, display_name) VALUES ('${id}', 'SUPERVISOR', 'SUPERVISOR REAL');
    INSERT INTO empresas(codigo, empresa, grupo, cidade, bairro, uf, vendedor, perfil_visita, categoria, visit_completed_vidas)
    SELECT i::text, 'EMPRESA ' || i, 'GRUPO ' || ((i - 1) % 532 + 1),
           CASE WHEN i <= 532 THEN 'FORTALEZA' ELSE 'CAUCAIA' END,
           'BAIRRO ' || ((i - 1) % 532 + 1), 'CE', 'VENDEDOR ' || ((i - 1) % 532 + 1),
           'HORARIO COMERCIAL', 'Crescimento', 10
    FROM generate_series(1, 1064) i;
    INSERT INTO visits(empresa_id, assigned_to_user_id, visit_date, completed_at)
    SELECT id, '${id}', '2026-12-01', '2026-12-01T15:00:00Z' FROM empresas;
  `);
  let role = "ADMIN";
  const database = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM app_sessions")) {
        return { rows: [{ id, profile_id: id, role, is_inactive: false }] };
      }
      return pg.query(sql, params);
    },
  } as unknown as Pool;
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  registerAgendaCompanyRoutes(app, database);
  const request = (body: unknown) => app.inject({
    method: "POST", url: "/api/agenda/companies/page",
    headers: { cookie: "odontoart_session=test" }, payload: body as Record<string, unknown>,
  });

  await t.test("532 groups plus city preserve total, page boundaries and every matching row", async () => {
    const seen = new Set<string>();
    for (let pageIndex = 0; pageIndex < 22; pageIndex += 1) {
      const response = await request({ ...payload(), pageIndex });
      assert.equal(response.statusCode, 200, response.body);
      const result = response.json();
      assert.equal(result.total, 532);
      assert.equal(result.data.length, pageIndex === 21 ? 7 : 25);
      for (const row of result.data) {
        assert.equal(row.cidade, "FORTALEZA");
        assert.ok(!seen.has(row.id), "Pages must not repeat companies");
        seen.add(row.id);
      }
    }
    assert.equal(seen.size, 532);
    const empty = await request({ ...payload(), pageIndex: 22 });
    assert.equal(empty.json().total, 532);
    assert.deepEqual(empty.json().data, []);
  });

  await t.test("large simultaneous column and supervisor filters combine with dates, flags and lives", async () => {
    const body = payload();
    Object.assign(body.filters.columns, {
      cod_1: groups.map((_, index) => String(index + 1)),
      empresa_nome: groups.map((_, index) => `EMPRESA ${index + 1}`),
      vendedor: groups.map((_, index) => `VENDEDOR ${index + 1}`),
      bairro: groups.map((_, index) => `BAIRRO ${index + 1}`),
      uf: ["CE"], perfil_visita: ["HORARIO COMERCIAL"], categoria: ["Crescimento"], situacao: ["Ativo"],
    });
    body.filters.global = "EMPRESA";
    body.filters.ranges = { vidas_ultima_visita: { from: "10", to: "10" } };
    body.supervisorNames = [...groups.map((_, index) => `SUPERVISOR ${index}`), "SUPERVISOR REAL"];
    body.supervisorFlagValues = ["CINZA"];
    body.latestVisitBounds = { from: "2026-12-01", to: "2026-12-31", active: true, invert: false };
    const response = await request(body);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().total, 532);
    body.latestVisitBounds.invert = true;
    const outside = await request(body);
    assert.equal(outside.statusCode, 200, outside.body);
    assert.equal(outside.json().total, 0);
  });

  await t.test("10,000 selected options are not truncated and long database values remain selectable", async () => {
    const body = payload();
    body.filters.columns.grupo = [...Array.from({ length: 10_000 }, (_, index) => `OUTRO ${index}`), "GRUPO 532"];
    const response = await request(body);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().total, 1);
    assert.equal(response.json().data[0].grupo, "GRUPO 532");
    const longGroup = "GRUPO " + "A".repeat(250);
    await pg.query("UPDATE empresas SET grupo = $1 WHERE codigo = '532'", [longGroup]);
    body.filters.columns.grupo = [longGroup];
    const longResponse = await request(body);
    assert.equal(longResponse.statusCode, 200, longResponse.body);
    assert.equal(longResponse.json().total, 1);
  });

  await t.test("malformed filters and pagination still fail with field and validation details", async () => {
    for (const [change, field] of [
      [{ pageIndex: -1 }, "pageIndex"],
      [{ pageSize: 101 }, "pageSize"],
      [{ filters: { columns: { grupo: [42] } } }, "filters.columns.grupo.0"],
      [{ filters: { columns: { unknown: ["value"] } } }, "filters.columns.unknown"],
      [{ supervisorFlagValues: ["INVALID"] }, "supervisorFlagValues.0"],
    ] as const) {
      const response = await request({ ...payload(), ...change });
      assert.equal(response.statusCode, 400, response.body);
      const error = response.json();
      assert.ok(error.message.includes(field));
      assert.ok(error.details.issues.some((issue: { path: string[]; message: string }) =>
        issue.path.join(".") === field && issue.message.length > 0));
    }
  });

  await t.test("large filters retain role authorization", async () => {
    role = "VENDEDOR";
    const response = await request(payload());
    assert.equal(response.statusCode, 403);
  });
});
