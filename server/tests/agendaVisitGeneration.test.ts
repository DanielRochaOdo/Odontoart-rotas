import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { env } from "node:process";
import { test } from "node:test";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { PGlite } from "@electric-sql/pglite";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import type { Pool } from "pg";

// Only an in-memory database is used; no production or ERP connection is made.
Object.assign(env, {
  DB_HOST: "localhost", DB_PORT: "5432", DB_NAME: "test", DB_USER: "test",
  DB_PASSWORD: "test", DB_RUNTIME_ROLE: "app_runtime", HOST: "localhost",
  PORT: "3000", PG_POOL_MAX: "1", APP_ORIGIN: "http://localhost:3000",
  AUTH_COOKIE_SECURE: "false", AUTH_SESSION_TTL_SECONDS: "1800",
});
const { registerAgendaVisitGenerationRoutes } = await import("../src/routes/agendaVisitGeneration.js");
const supervisorId = "00000000-0000-4000-8000-000000000001";
const vendorId = "00000000-0000-4000-8000-000000000002";
const assistantId = "00000000-0000-4000-8000-000000000003";
const adminId = "00000000-0000-4000-8000-000000000004";

test("Agenda generates routes for past dates and preserves existing visit safeguards", async (t) => {
  const pg = new PGlite({ extensions: { unaccent } });
  t.after(() => pg.close());
  for (const name of [
    "001_initial_schema.sql", "003_active_business_records.sql", "005_agenda_text_normalization.sql",
    "007_visit_assignment_uniqueness.sql", "013_erp_sync_unlock_sessions.sql",
    "018_unique_route_per_assignee_date.sql", "019_admin_role.sql",
  ]) {
    await pg.exec(`BEGIN; ${await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8")} COMMIT;`);
  }
  for (const [id, role] of [[supervisorId, "SUPERVISOR"], [vendorId, "VENDEDOR"], [assistantId, "ASSISTENTE"], [adminId, "ADMIN"]]) {
    await pg.query("INSERT INTO app_users(id, email, password_hash, created_at) VALUES ($1, $2, 'unused', now())", [id, `${role}@example.invalid`]);
    await pg.query(
      "INSERT INTO profiles(id, user_id, role, display_name, supervisor_id) VALUES ($1, $1, $2::user_role, $2, $3)",
      [id, role, role === "VENDEDOR" ? supervisorId : null],
    );
    await pg.query("INSERT INTO app_sessions(user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
      [id, createHash("sha256").update(id).digest("hex")]);
  }
  const query = async (sql: string, params?: unknown[]) => {
    const result = await pg.query(sql, params);
    return { rows: result.rows, rowCount: result.fields.length ? result.rows.length : result.affectedRows };
  };
  const database = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as Pool;
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  registerAgendaVisitGenerationRoutes(app, database);
  const { rows: [dates] } = await pg.query<{ yesterday: string; previous_year: string; today: string; tomorrow: string }>(`
    SELECT (today - 1)::text AS yesterday, (today - interval '1 year')::date::text AS previous_year,
           today::text, (today + 1)::text AS tomorrow
    FROM (SELECT (now() AT TIME ZONE 'America/Fortaleza')::date AS today) clock
  `);
  const generate = (companyId: string, date: string, actorId = supervisorId, type: "VENDEDOR" | "SUPERVISOR" = "VENDEDOR") => app.inject({
    method: "POST", url: "/api/agenda/visits/generate",
    headers: { origin: env.APP_ORIGIN, cookie: `odontoart_session=${actorId}` },
    payload: {
      visit_date: date, generation_type: type, empresa_ids: [companyId],
      assignee_user_ids: [type === "VENDEDOR" ? vendorId : supervisorId],
      supervisor_reasons: type === "SUPERVISOR" ? [{ empresa_id: companyId, reason: "RELACIONAMENTO" }] : [],
    },
  });
  const addCompany = async () => {
    const { rows: [company] } = await pg.query<{ id: string }>("INSERT INTO empresas(empresa) VALUES ('EMPRESA TESTE') RETURNING id");
    return company.id;
  };

  for (const [actorId, role] of [[supervisorId, "SUPERVISOR"], [assistantId, "ASSISTENTE"], [adminId, "ADMIN"]]) {
    for (const date of [dates.yesterday, dates.previous_year, dates.today, dates.tomorrow]) {
      await t.test(`${role} can generate vendor visits on ${date}`, async () => {
        const companyId = await addCompany();
        const response = await generate(companyId, date, actorId);
        assert.equal(response.statusCode, 200, response.body);
        assert.deepEqual(response.json(), { generated_visits: 1, routes: 1, companies: 1 });
        const { rows } = await pg.query(`
          SELECT v.visit_date::text, r.date::text AS route_date, v.assigned_to_user_id,
                 v.created_by, v.completed_at, v.visit_type,
                 (e.visit_generated_at AT TIME ZONE 'America/Fortaleza')::date::text AS generated_date,
                 s.empresa_id AS stop_company
          FROM visits v JOIN routes r ON r.id = v.route_id
          JOIN empresas e ON e.id = v.empresa_id
          JOIN route_stops s ON s.route_id = r.id AND s.empresa_id = v.empresa_id
          WHERE v.empresa_id = $1
        `, [companyId]);
        assert.deepEqual(rows, [{ visit_date: date, route_date: date, assigned_to_user_id: vendorId,
          created_by: actorId, completed_at: null, visit_type: "VENDEDOR", generated_date: date, stop_company: companyId }]);
        const audit = await pg.query<{ date: string; user_id: string }>(
          "SELECT new_data->>'visit_date' AS date, user_id FROM audit_logs WHERE table_name = 'visits' AND new_data->>'empresa_id' = $1",
          [companyId],
        );
        assert.deepEqual(audit.rows, [{ date, user_id: actorId }]);
      });
    }
  }

  for (const actorId of [supervisorId, adminId]) {
    await t.test(`supervisor routes support past dates with their reason and supervisor link (${actorId})`, async () => {
      const companyId = await addCompany();
      const response = await generate(companyId, dates.previous_year, actorId, "SUPERVISOR");
      assert.equal(response.statusCode, 200, response.body);
      const { rows } = await pg.query(`
        SELECT v.visit_date::text, r.date::text AS route_date, v.visit_type, v.supervisor_reason,
               vs.supervisor_user_id, v.completed_at
        FROM visits v JOIN routes r ON r.id = v.route_id
        JOIN visit_supervisors vs ON vs.visit_id = v.id WHERE v.empresa_id = $1
      `, [companyId]);
      assert.deepEqual(rows, [{ visit_date: dates.previous_year, route_date: dates.previous_year,
        visit_type: "SUPERVISOR_RELACIONAMENTO", supervisor_reason: "RELACIONAMENTO", supervisor_user_id: supervisorId, completed_at: null }]);
    });
  }

  await t.test("repeated past generation reuses the route, visit and stop", async () => {
    const companyId = await addCompany();
    const first = await generate(companyId, dates.yesterday);
    assert.equal(first.statusCode, 200, first.body);
    const saved = await pg.query("SELECT id, route_id FROM visits WHERE empresa_id = $1", [companyId]);
    const second = await generate(companyId, dates.yesterday);
    assert.equal(second.statusCode, 200, second.body);
    assert.deepEqual((await pg.query("SELECT id, route_id FROM visits WHERE empresa_id = $1", [companyId])).rows, saved.rows);
    assert.equal((await pg.query("SELECT id FROM routes WHERE assigned_to_user_id = $1 AND date = $2", [vendorId, dates.yesterday])).rows.length, 1);
    assert.equal((await pg.query("SELECT id FROM route_stops WHERE empresa_id = $1", [companyId])).rows.length, 1);
  });

  await t.test("completed past visits remain protected from regeneration", async () => {
    const companyId = await addCompany();
    const initial = await generate(companyId, dates.yesterday);
    assert.equal(initial.statusCode, 200, initial.body);
    await pg.query("UPDATE visits SET completed_at = now(), completed_vidas = 3 WHERE empresa_id = $1", [companyId]);
    const before = await pg.query("SELECT to_jsonb(v) AS data FROM visits v WHERE empresa_id = $1", [companyId]);
    const response = await generate(companyId, dates.yesterday);
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().code, "AGENDA_VISIT_ALREADY_COMPLETED");
    assert.deepEqual((await pg.query("SELECT to_jsonb(v) AS data FROM visits v WHERE empresa_id = $1", [companyId])).rows, before.rows);
  });

  await t.test("invalid dates and unauthorized generation still fail without creating visits", async () => {
    const companyId = await addCompany();
    for (const date of ["", "2025-02-29", "2026-13-01"]) {
      const response = await generate(companyId, date);
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(response.json().code, "INVALID_AGENDA_GENERATION");
    }
    const vendor = await generate(companyId, dates.yesterday, vendorId);
    assert.equal(vendor.statusCode, 403, vendor.body);
    assert.equal(vendor.json().code, "AGENDA_GENERATION_FORBIDDEN");
    const assistant = await generate(companyId, dates.yesterday, assistantId, "SUPERVISOR");
    assert.equal(assistant.statusCode, 403, assistant.body);
    assert.equal(assistant.json().code, "SUPERVISOR_GENERATION_FORBIDDEN");
    assert.equal((await pg.query("SELECT id FROM visits WHERE empresa_id = $1", [companyId])).rows.length, 0);
  });
});
