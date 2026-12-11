import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { env } from "node:process";
import { test } from "node:test";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { getSupervisorEmpresaFlagMeta, parseDateKey } from "../../src/lib/supervisorVisits.js";

Object.assign(env, {
  DB_HOST: "localhost", DB_PORT: "5432", DB_NAME: "test", DB_USER: "test",
  DB_PASSWORD: "test", DB_RUNTIME_ROLE: "app_runtime", HOST: "localhost",
  PORT: "3000", PG_POOL_MAX: "1", APP_ORIGIN: "http://localhost:3000",
  AUTH_COOKIE_SECURE: "false", AUTH_SESSION_TTL_SECONDS: "1800",
});
const { registerAgendaCompanyRoutes } = await import("../src/routes/agendaCompanies.js");
const { registerSupervisorVisitReadRoutes } = await import("../src/routes/supervisorVisitReads.js");
const viewerId = "00000000-0000-4000-8000-000000000001";
const otherSupervisorId = "00000000-0000-4000-8000-000000000002";
const headers = { cookie: "odontoart_session=test" };

test("Supervisor flags change at Fortaleza midnight, regardless of the device timezone", () => {
  assert.deepEqual(getSupervisorEmpresaFlagMeta("2026-09-11", new Date("2026-12-11T02:59:59Z")), {
    color: "VERDE", daysSince: 90, lastVisitDate: "2026-09-11",
  });
  assert.deepEqual(getSupervisorEmpresaFlagMeta("2026-09-11", new Date("2026-12-11T03:00:00Z")), {
    color: "AMARELO", daysSince: 91, lastVisitDate: "2026-09-11",
  });
  assert.equal(getSupervisorEmpresaFlagMeta("2026-06-13", new Date("2026-12-11T02:59:59Z")).color, "AMARELO");
  assert.equal(getSupervisorEmpresaFlagMeta("2026-06-13", new Date("2026-12-11T03:00:00Z")).color, "VERMELHO");
  assert.equal(getSupervisorEmpresaFlagMeta("2026-12-11", new Date("2026-12-11T03:00:00Z")).daysSince, 0);
  assert.equal(parseDateKey("2026-12-11T02:59:59Z"), "2026-12-10");
});

test("Missing supervisor history is gray; invalid dates expose an error", () => {
  assert.deepEqual(getSupervisorEmpresaFlagMeta(null), { color: "CINZA", daysSince: null, lastVisitDate: null });
  for (const value of ["invalid", "2026-02-30", "2026-13-01"]) {
    assert.throws(() => getSupervisorEmpresaFlagMeta(value), /Data inválida para a visita de supervisão/);
  }
});

test("Supervisor flags filter the last performed visit before pagination and agree with displayed metadata", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  for (const name of ["001_initial_schema.sql", "003_active_business_records.sql", "013_erp_sync_unlock_sessions.sql", "019_admin_role.sql"]) {
    await pg.exec(await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  }
  await pg.query(`
    INSERT INTO app_users(id, email, password_hash, created_at)
    VALUES ($1, 'viewer@example.invalid', 'unused', now()), ($2, 'other@example.invalid', 'unused', now())
  `, [viewerId, otherSupervisorId]);
  await pg.query(`
    INSERT INTO profiles(user_id, role, display_name)
    VALUES ($1, 'SUPERVISOR', 'SUPERVISOR LOGADO'), ($2, 'SUPERVISOR', 'OUTRO SUPERVISOR')
  `, [viewerId, otherSupervisorId]);

  const expected = new Map<string, { id: string; color: string; days: number | null }>();
  const addCompany = async (code: string, color: string, days: number | null) => {
    const result = await pg.query<{ id: string }>(`
      INSERT INTO empresas(codigo, empresa, cidade) VALUES ($1, $1, 'FORTALEZA') RETURNING id
    `, [code]);
    const id = result.rows[0].id;
    expected.set(code, { id, color, days });
    return id;
  };
  const addVisit = async (empresaId: string, days: number, options: {
    type?: string; pending?: boolean; notPerformed?: boolean; deleted?: boolean; registeredDaysAgo?: number;
  } = {}) => {
    const result = await pg.query<{ id: string }>(`
      INSERT INTO visits(empresa_id, assigned_to_user_id, assigned_to_name, visit_date,
                         completed_at, visit_type, no_visit_reason, deleted_at, supervisor_reason)
      VALUES ($1, $2, 'OUTRO SUPERVISOR', (now() AT TIME ZONE 'America/Fortaleza')::date - $3::integer,
              CASE WHEN $4::boolean THEN NULL ELSE now() - ($5::integer * interval '1 day') END,
              $6, CASE WHEN $7::boolean THEN 'EMPRESA FECHADA' END,
              CASE WHEN $8::boolean THEN now() END, 'RELACIONAMENTO')
      RETURNING id
    `, [empresaId, otherSupervisorId, days, options.pending ?? false,
      options.registeredDaysAgo ?? 0, options.type ?? "SUPERVISOR_RELACIONAMENTO",
      options.notPerformed ?? false, options.deleted ?? false]);
    return result.rows[0].id;
  };

  for (const [days, color] of [[0, "VERDE"], [90, "VERDE"], [91, "AMARELO"], [180, "AMARELO"], [181, "VERMELHO"]] as const) {
    await addVisit(await addCompany(`LIMITE-${days}`, color, days), days);
  }
  const delayedId = await addCompany("REGISTRO-ATRASADO", "VERDE", 90);
  await addVisit(delayedId, 90, { registeredDaysAgo: 2 });
  await addVisit(delayedId, 181);

  await addCompany("SEM-HISTORICO", "CINZA", null);
  for (const [code, options] of [
    ["VENDEDOR", { type: "VENDEDOR" }],
    ["PENDENTE", { pending: true }],
    ["NAO-REALIZADA", { notPerformed: true }],
    ["EXCLUIDA", { deleted: true }],
  ] as const) {
    await addVisit(await addCompany(`SOMENTE-${code}`, "CINZA", null), 0, options);
    const id = await addCompany(`RECENTE-${code}`, "VERMELHO", 181);
    await addVisit(id, 181);
    await addVisit(id, 0, options);
  }
  const linkedId = await addCompany("DOIS-SUPERVISORES", "VERDE", 45);
  const linkedVisitId = await addVisit(linkedId, 45);
  await pg.query("INSERT INTO visit_supervisors(visit_id, supervisor_user_id) VALUES ($1, $2), ($1, $3)",
    [linkedVisitId, viewerId, otherSupervisorId]);
  for (let i = 0; i < 28; i += 1) {
    await addVisit(await addCompany(`PAGINACAO-${i}`, "VERDE", 10), 10);
  }

  let role = "SUPERVISOR";
  const database = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM app_sessions")) {
        return { rows: [{ id: viewerId, profile_id: viewerId, role, is_inactive: false }] };
      }
      return pg.query(sql, params);
    },
  } as unknown as Pool;
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  registerAgendaCompanyRoutes(app, database);
  registerSupervisorVisitReadRoutes(app, database);
  const page = (flags: string[], pageIndex = 0, columns: Record<string, string[]> = {}) => app.inject({
    method: "POST", url: "/api/agenda/companies/page", headers,
    payload: {
      pageIndex, pageSize: 7, filters: { columns }, supervisorNames: [], supervisorFlagValues: flags,
      latestVisitBounds: { from: null, to: null, invert: false, active: false },
    },
  });
  const metadata = (supervisorUserId?: string) => app.inject({
    method: "POST", url: "/api/agenda/supervisor-visit-data", headers,
    payload: { empresa_ids: [...expected.values()].map(({ id }) => id), supervisor_user_id: supervisorUserId },
  });
  const { rows: [clock] } = await pg.query<{ today: string }>(
    "SELECT (now() AT TIME ZONE 'America/Fortaleza')::date::text AS today",
  );
  const now = new Date(`${clock.today}T12:00:00-03:00`);

  for (const accountRole of ["SUPERVISOR", "ADMIN", "ASSISTENTE"]) {
    await t.test(`${accountRole} includes other supervisors and preserves every color's page count`, async () => {
      role = accountRole;
      const details = await metadata();
      assert.equal(details.statusCode, 200, details.body);
      const latestById = new Map<string, { visit_date: string; assigned_to_name: string }>(
        details.json().data.map((row: { empresa_id: string; visit_date: string; assigned_to_name: string }) => [row.empresa_id, row]),
      );
      assert.equal(latestById.size, [...expected.values()].filter(({ days }) => days !== null).length);

      for (const color of ["VERDE", "AMARELO", "VERMELHO", "CINZA"]) {
        const matches = [...expected.entries()].filter(([, value]) => value.color === color);
        const seen = new Set<string>();
        const pages = Math.ceil(matches.length / 7);
        for (let index = 0; index <= pages; index += 1) {
          const response = await page([color], index);
          assert.equal(response.statusCode, 200, response.body);
          const result = response.json();
          assert.equal(result.total, matches.length);
          assert.equal(result.data.length, Math.max(0, Math.min(7, matches.length - index * 7)));
          for (const row of result.data) {
            const fixture = expected.get(row.cod_1);
            assert.ok(fixture);
            assert.equal(fixture.color, color);
            assert.ok(!seen.has(row.id), "A company must not repeat across pages or supervisor links");
            seen.add(row.id);
            const latest = latestById.get(row.id);
            assert.equal(row.latest_supervisor_visit_date, latest?.visit_date ?? null);
            const displayed = getSupervisorEmpresaFlagMeta(latest?.visit_date, now);
            assert.equal(displayed.color, color);
            assert.equal(displayed.daysSince, fixture.days);
            if (latest) assert.equal(latest.assigned_to_name, "OUTRO SUPERVISOR");
          }
        }
        assert.deepEqual([...seen].sort(), matches.map(([, value]) => value.id).sort());
      }
    });
  }

  await t.test("multiple flag selections combine with company filters without changing the total", async () => {
    role = "SUPERVISOR";
    const combined = await page(["VERDE", "AMARELO"], 0, { cod_1: ["LIMITE-0", "LIMITE-91", "LIMITE-181"] });
    assert.equal(combined.statusCode, 200, combined.body);
    assert.equal(combined.json().total, 2);
    assert.deepEqual(combined.json().data.map((row: { cod_1: string }) => row.cod_1).sort(), ["LIMITE-0", "LIMITE-91"]);
    const unfiltered = await page([]);
    assert.equal(unfiltered.statusCode, 200, unfiltered.body);
    assert.equal(unfiltered.json().total, expected.size);
  });

  await t.test("explicit supervisor scope still honors participation and role authorization", async () => {
    role = "SUPERVISOR";
    const own = await metadata(viewerId);
    assert.equal(own.statusCode, 200, own.body);
    assert.deepEqual(own.json().data.map((row: { empresa_id: string }) => row.empresa_id), [linkedId]);
    assert.equal((await metadata(otherSupervisorId)).statusCode, 403);
    role = "ASSISTENTE";
    assert.equal((await metadata(otherSupervisorId)).statusCode, 200);
    role = "VENDEDOR";
    assert.equal((await page(["VERDE"])).statusCode, 403);
    assert.equal((await metadata()).statusCode, 403);
  });
});
