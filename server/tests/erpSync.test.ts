import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { applySyncItem, claimSyncItem, failSyncItem, getSyncRun, getSyncScope, recoverInterruptedSync, startSyncRun } from "../src/erpSyncService.js";
import { prepareErpCompany } from "../src/erpSyncDomain.js";

const actor = { id: "00000000-0000-4000-8000-000000000001", name: "Admin" };
const matrix = "00000000-0000-4000-8000-000000000002";
const branch = "00000000-0000-4000-8000-000000000003";
const adjustment = { IdReajuste: 11622, CdPlano: 2, EmpresaReajuste: "10", EmpresaDataReajuste: "09/12/2026", EmpresaValorAnterior: "27,0000", EmpresaValorAtual: "29,70" };
const payload = (overrides: Record<string, unknown> = {}) => ({ dados: [{ Id: 239, NomeFantazia: "Empresa ERP", AssociadoTotal: 52, ValorTitular: "29.70", Logradouro: "Rua da matriz", Numero: 10, MunicipioNome: "Fortaleza", HistoricoReajuste: [adjustment], ...overrides }] });

const setup = async () => {
  const pg = new PGlite();
  for (const name of ["001_initial_schema.sql", "003_active_business_records.sql", "010_empresas_dedupe_key_updates.sql", "011_active_company_dedupe.sql", "013_erp_sync_unlock_sessions.sql", "019_admin_role.sql", "020_general_erp_sync.sql"]) {
    await pg.exec(`BEGIN; ${await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8")} COMMIT;`);
  }
  await pg.query("INSERT INTO public.app_users (id,email,password_hash,created_at) VALUES ($1,'admin@example.invalid','unused',now())", [actor.id]);
  await pg.query(`INSERT INTO public.empresas (id,codigo,empresa,obs,endereco,cidade,vidas_qtde,valor,pessoa,contato,perfil_visita,categoria)
    VALUES ($1,'239','Empresa local',NULL,'Matriz antiga','Cidade antiga',48,27,'Contato matriz','111','REUNIAO','Neutro'),
           ($2,'239','Empresa local','Filial Centro','Rua da filial','Cidade da filial',48,27,'Contato filial','222','VISITA','Queda')`, [matrix, branch]);
  const query = async (sql: string, params?: unknown[]) => { const result = await pg.query(sql, params); return { rows: result.rows, rowCount: result.fields.length ? result.rows.length : result.affectedRows }; };
  const db = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as Pool;
  return { pg, db };
};

test("general Sync deduplicates codes, updates common fields, preserves branches, audits and stores history", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  await pg.exec("INSERT INTO empresas(codigo,empresa) VALUES (NULL,'Sem codigo'),('   ','Vazio'); INSERT INTO empresas(codigo,empresa,deleted_at) VALUES ('999','Excluida',now())");
  assert.deepEqual(await getSyncScope(db), { unique_codes: 1, linked_companies: 2, companies_without_code: 2 });
  const run = await startSyncRun(db, actor, { mode: "all" });
  assert.equal(run.total_codes, 1); assert.equal(run.total_companies, 2);
  await assert.rejects(startSyncRun(db, actor, { mode: "all" }), /sincronização em andamento/);
  const item = await claimSyncItem(db); assert.ok(item);
  assert.equal(await claimSyncItem(db), null);
  assert.equal(await applySyncItem(db, item, payload()), "updated");
  const rows = (await pg.query<Record<string, unknown>>("SELECT * FROM empresas WHERE codigo='239' ORDER BY id")).rows;
  assert.equal(rows[0].endereco, "Matriz antiga"); assert.equal(rows[0].cidade, "Cidade antiga");
  assert.equal(rows[0].empresa, "Empresa local"); assert.equal(rows[1].empresa, "Empresa local");
  assert.equal(rows[1].endereco, "Rua da filial"); assert.equal(rows[1].cidade, "Cidade da filial");
  assert.equal(Number(rows[1].vidas_qtde), 52); assert.equal(Number(rows[1].valor), 29.7);
  assert.equal(rows[1].pessoa, "Contato filial"); assert.equal(rows[1].contato, "222");
  assert.equal(rows[1].perfil_visita, "VISITA"); assert.equal(rows[1].categoria, "Queda"); assert.equal(rows[1].obs, "Filial Centro");
  assert.equal((await pg.query("SELECT * FROM erp_company_adjustments")).rows.length, 1);
  assert.equal((await pg.query("SELECT * FROM audit_logs WHERE table_name='empresas'")).rows.length, 2);
  const completed = await getSyncRun(db, run.id);
  assert.equal(completed.status, "completed"); assert.equal(completed.updated, 1);
  assert.equal(completed.updated_companies, 2); assert.equal(completed.changed_adjustments, 1);
  assert.equal(completed.warning_codes, 1);
  assert.equal(await claimSyncItem(db), null);

  // Identical data must not touch companies, their timestamps, audit, or history.
  const before = await pg.query("SELECT id, updated_at FROM empresas ORDER BY id");
  const historyBefore = await pg.query("SELECT updated_at FROM erp_company_adjustments");
  const second = await startSyncRun(db, actor, { mode: "all" });
  const next = await claimSyncItem(db); assert.ok(next);
  assert.equal(await applySyncItem(db, next, payload()), "no_changes");
  assert.deepEqual((await pg.query("SELECT id, updated_at FROM empresas ORDER BY id")).rows, before.rows);
  assert.deepEqual((await pg.query("SELECT updated_at FROM erp_company_adjustments")).rows, historyBefore.rows);
  assert.equal((await pg.query("SELECT * FROM audit_logs WHERE table_name='empresas'")).rows.length, 2);
  assert.equal((await getSyncRun(db, second.id)).no_changes, 1);
});

test("a branch is updated even when the matrix is already current", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  await pg.query("UPDATE empresas SET empresa='Empresa ERP',vidas_qtde=52,valor=29.7,endereco='Rua da matriz, 10',cidade='Fortaleza' WHERE id=$1", [matrix]);
  const run = await startSyncRun(db, actor, { mode: "all" }); const item = await claimSyncItem(db); assert.ok(item);
  await applySyncItem(db, item, payload({ HistoricoReajuste: [] }));
  assert.equal((await getSyncRun(db, run.id)).updated_companies, 1);
  assert.equal(Number((await pg.query<{ vidas_qtde: number }>("SELECT vidas_qtde FROM empresas WHERE id=$1", [branch])).rows[0].vidas_qtde), 52);
});

test("legacy units sharing a code keep their names, addresses and unique keys without Obs", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  // Reproduce the production shape: 13 distinct units; most have empty Obs
  // and the same nome_fantasia, so their names distinguish the unique keys.
  for (let index = 0; index < 13; index++) {
    await pg.query(`INSERT INTO empresas(codigo,empresa,nome_fantasia,obs,endereco,cidade,uf,bairro,cep,complemento,vidas_qtde,valor,dedupe_key)
      VALUES ('1050',$1,$2,$3,$4,$5,'CE',$6,$7,$8,48,27,
        '1050|' || lower($1) || '|' || lower(coalesce($2,'')) || '|' || lower(coalesce($3,'')))`,
    [`Loja - Unidade ${index}`, index > 0 && index < 11 ? '1050' : null, index >= 11 ? `Filial ${index}` : null,
      `Rua da unidade ${index}`, `Cidade ${index}`, `Bairro ${index}`, `60000-00${index % 10}`, `Sala ${index}`]);
  }
  const identityQuery = "SELECT id,empresa,nome_fantasia,obs,endereco,cidade,uf,bairro,cep,complemento,dedupe_key FROM empresas WHERE codigo='1050' ORDER BY id";
  const before = (await pg.query(identityQuery)).rows;
  const run = await startSyncRun(db, actor, { mode: 'selected', codes: ['1050'] });
  const item = await claimSyncItem(db); assert.ok(item);
  assert.equal(await applySyncItem(db, item, payload({ Id: 1050, NomeFantazia: 'Loja ERP' })), 'updated');
  assert.deepEqual((await pg.query(identityQuery)).rows, before);
  assert.equal((await getSyncRun(db, run.id)).updated_companies, 13);
  const units = (await pg.query<{ vidas_qtde: number; valor: number }>("SELECT vidas_qtde,valor FROM empresas WHERE codigo='1050'")).rows;
  assert.ok(units.every((unit) => Number(unit.vidas_qtde) === 52 && Number(unit.valor) === 29.7));
  const detail = (await pg.query<{ details: { companies: Array<{ name: string; changes: Array<{ field: string }> }>; warnings: string[] } }>("SELECT details FROM erp_sync_run_items WHERE id=$1", [item.id])).rows[0].details;
  assert.ok(detail.companies.every((unit) => unit.name.startsWith('Loja - Unidade')));
  assert.ok(detail.companies.every((unit) => unit.changes.every((change) => !['empresa','endereco','cidade','uf','bairro','cep','complemento'].includes(change.field))));
  assert.ok(detail.warnings.some((warning) => /compartilhado/.test(warning)));
  assert.equal((await pg.query("SELECT * FROM erp_company_adjustments WHERE codigo='1050'")).rows.length, 1);
  const timestamps = (await pg.query("SELECT id,updated_at FROM empresas WHERE codigo='1050' ORDER BY id")).rows;
  await startSyncRun(db, actor, { mode: 'selected', codes: ['1050'] });
  const second = await claimSyncItem(db); assert.ok(second);
  assert.equal(await applySyncItem(db, second, payload({ Id: 1050, NomeFantazia: 'Loja ERP' })), 'no_changes');
  assert.deepEqual((await pg.query("SELECT id,updated_at FROM empresas WHERE codigo='1050' ORDER BY id")).rows, timestamps);
  assert.equal((await pg.query("SELECT * FROM audit_logs WHERE table_name='empresas'")).rows.length, 13);
});

test("a single unmarked company still receives the ERP name and address", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  await pg.query("UPDATE empresas SET deleted_at=now() WHERE id=$1", [branch]);
  await startSyncRun(db, actor, { mode: 'all' }); const item = await claimSyncItem(db); assert.ok(item);
  await applySyncItem(db, item, payload());
  const row = (await pg.query<{ empresa: string; endereco: string; cidade: string }>("SELECT empresa,endereco,cidade FROM empresas WHERE id=$1", [matrix])).rows[0];
  assert.equal(row.empresa, 'Empresa ERP'); assert.equal(row.endereco, 'Rua da matriz, 10'); assert.equal(row.cidade, 'Fortaleza');
});

test("a branch alone in the selection keeps its local identity", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  await pg.query("UPDATE empresas SET deleted_at=now() WHERE id=$1", [matrix]);
  await pg.query("UPDATE empresas SET empresa='Nome da filial' WHERE id=$1", [branch]);
  await startSyncRun(db, actor, { mode: 'all' }); const item = await claimSyncItem(db); assert.ok(item);
  await applySyncItem(db, item, payload());
  const row = (await pg.query<{ empresa: string; endereco: string; vidas_qtde: number }>("SELECT empresa,endereco,vidas_qtde FROM empresas WHERE id=$1", [branch])).rows[0];
  assert.equal(row.empresa, 'Nome da filial'); assert.equal(row.endereco, 'Rua da filial'); assert.equal(Number(row.vidas_qtde), 52);
});

test("a new unit after the snapshot protects existing identity but is not updated by that run", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  await pg.query("UPDATE empresas SET deleted_at=now() WHERE id=$1", [branch]);
  await startSyncRun(db, actor, { mode: 'all' });
  await pg.exec("INSERT INTO empresas(codigo,empresa,endereco,vidas_qtde) VALUES ('239','Nova unidade','Outro local',5)");
  const item = await claimSyncItem(db); assert.ok(item); assert.equal(item.company_ids.length, 1);
  await applySyncItem(db, item, payload());
  const row = (await pg.query<{ empresa: string; endereco: string; vidas_qtde: number }>("SELECT empresa,endereco,vidas_qtde FROM empresas WHERE id=$1", [matrix])).rows[0];
  assert.equal(row.empresa, 'Empresa local'); assert.equal(row.endereco, 'Matriz antiga'); assert.equal(Number(row.vidas_qtde), 52);
  assert.equal(Number((await pg.query<{ vidas_qtde: number }>("SELECT vidas_qtde FROM empresas WHERE empresa='Nova unidade'")).rows[0].vidas_qtde), 5);
});

test("malformed or mismatched ERP responses fail explicitly without modifying any company", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  const run = await startSyncRun(db, actor, { mode: "all" }); const item = await claimSyncItem(db); assert.ok(item);
  const before = (await pg.query("SELECT * FROM empresas ORDER BY id")).rows;
  await assert.rejects(applySyncItem(db, item, payload({ AssociadoTotal: null })), /AssociadoTotal/);
  await assert.rejects(applySyncItem(db, item, payload({ Id: 999 })), /correspondências exatas/);
  await assert.rejects(applySyncItem(db, item, payload({ HistoricoReajuste: [{ ...adjustment, EmpresaValorAtual: "inválido" }] })), /Histórico de reajustes inválido/);
  assert.deepEqual((await pg.query("SELECT * FROM empresas ORDER BY id")).rows, before);
  await failSyncItem(db, item, "Resposta incompleta: AssociadoTotal ausente");
  assert.equal((await getSyncRun(db, run.id)).failed, 1);
  const retry = await startSyncRun(db, actor, { mode: "retry", source_run_id: run.id });
  assert.equal(retry.mode, "retry"); assert.equal(retry.total_codes, 1);
  const retried = await claimSyncItem(db); assert.ok(retried); await applySyncItem(db, retried, payload());
  assert.equal((await getSyncRun(db, retry.id)).status, "completed");
  assert.equal((await getSyncRun(db, run.id)).status, "completed_with_errors");
});

test("database errors roll back companies, history and audit together", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  await pg.exec("ALTER TABLE erp_company_adjustments ADD CONSTRAINT reject_history CHECK (id_reajuste <> 11622)");
  await startSyncRun(db, actor, { mode: "all" }); const item = await claimSyncItem(db); assert.ok(item);
  const before = (await pg.query("SELECT * FROM empresas ORDER BY id")).rows;
  await assert.rejects(applySyncItem(db, item, payload()), /reject_history/);
  assert.deepEqual((await pg.query("SELECT * FROM empresas ORDER BY id")).rows, before);
  assert.equal((await pg.query("SELECT * FROM audit_logs WHERE table_name='empresas'")).rows.length, 0);
  assert.equal((await pg.query("SELECT * FROM erp_company_adjustments")).rows.length, 0);
});

test("restarts mark interrupted codes failed, preserve pending codes and do not replay them silently", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  const run = await startSyncRun(db, actor, { mode: "selected", codes: ["239", "404", "239"] });
  assert.equal(run.total_codes, 2);
  const first = await claimSyncItem(db); assert.ok(first); assert.equal(first.codigo, "239");
  assert.equal(await recoverInterruptedSync(db), 1);
  const next = await claimSyncItem(db); assert.ok(next); assert.equal(next.codigo, "404");
  await applySyncItem(db, next, null);
  const completed = await getSyncRun(db, run.id);
  assert.equal(completed.failed, 1); assert.equal(completed.local_not_found, 1); assert.equal(completed.processed_codes, 2);
  assert.equal(completed.status, "completed_with_errors");
  assert.equal(await claimSyncItem(db), null);
});

test("history merges by plan/id, sorts newest first and never erases omitted records", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  await startSyncRun(db, actor, { mode: "all" }); const first = await claimSyncItem(db); assert.ok(first);
  await applySyncItem(db, first, payload());
  const secondRun = await startSyncRun(db, actor, { mode: "all" }); const second = await claimSyncItem(db); assert.ok(second);
  await applySyncItem(db, second, payload({ HistoricoReajuste: [{ ...adjustment, CdPlano: 18 }, { ...adjustment, IdReajuste: 12, CdPlano: 20, EmpresaDataReajuste: "01/01/2020" }, { ...adjustment, CdPlano: 118 }] }));
  assert.equal((await getSyncRun(db, secondRun.id)).changed_adjustments, 2);
  assert.equal((await pg.query("SELECT * FROM erp_company_adjustments")).rows.length, 3);
  await startSyncRun(db, actor, { mode: "all" }); const third = await claimSyncItem(db); assert.ok(third);
  await applySyncItem(db, third, payload({ HistoricoReajuste: [{ ...adjustment, EmpresaValorAtual: "30" }] }));
  const detail = (await pg.query<{ details: { history: Array<{ data: string }>; history_changes: Array<{ before: { valorAtual: number }; after: { valorAtual: number } }> } }>("SELECT details FROM erp_sync_run_items WHERE id=$1", [third.id])).rows[0].details;
  assert.equal(detail.history.length, 3); assert.equal(detail.history.at(-1)?.data, "2020-01-01");
  assert.equal(detail.history_changes[0].before.valorAtual, 29.7); assert.equal(detail.history_changes[0].after.valorAtual, 30);
});

test("new companies are not silently included after a run starts; missing ERP is distinct from failure", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  const run = await startSyncRun(db, actor, { mode: "all" });
  await pg.exec("INSERT INTO empresas(codigo,empresa,obs,vidas_qtde) VALUES ('239','Nova filial','Filial posterior',5)");
  const item = await claimSyncItem(db); assert.ok(item); await applySyncItem(db, item, payload());
  assert.equal((await getSyncRun(db, run.id)).updated_companies, 2);
  assert.equal(Number((await pg.query<{ vidas_qtde: number }>("SELECT vidas_qtde FROM empresas WHERE obs='Filial posterior'")).rows[0].vidas_qtde), 5);
  const nextRun = await startSyncRun(db, actor, { mode: "selected", codes: ["239"] }); const next = await claimSyncItem(db); assert.ok(next);
  assert.equal(nextRun.total_companies, 3); await applySyncItem(db, next, { dados: [] });
  assert.equal((await getSyncRun(db, nextRun.id)).erp_not_found, 1);
  assert.equal((await pg.query<{ details: unknown }>("SELECT details FROM erp_sync_run_items WHERE id=$1", [next.id])).rows[0].details, null);
  assert.equal((await pg.query("SELECT * FROM audit_logs WHERE table_name='empresas'")).rows.length, 2);
});

test("history parser and numeric fields accept Brazilian and decimal formats without zero defaults", () => {
  assert.equal(prepareErpCompany(payload({ ValorTitular: "27.50", AssociadoTotal: 0 }), "239")?.updates.valor, 27.5);
  assert.equal(prepareErpCompany(payload({ ValorTitular: "1.027,50" }), "239")?.updates.valor, 1027.5);
  assert.throws(() => prepareErpCompany({ mensagem: "erro" }, "239"), /Resposta incompleta/);
  assert.equal(prepareErpCompany(payload({ ValorTitular: "100", PrecoPlano: [{ Plano: 118, ValorTitular: "99" }, { Plano: 18, ValorTitular: "40" }, { Plano: 2, ValorTitular: "30" }] }), "239")?.updates.valor, 30);
});

test("general scope includes more than 1000 codes while manual selections stay bounded", async (t) => {
  const { pg, db } = await setup(); t.after(() => pg.close());
  await pg.exec("INSERT INTO empresas(codigo,empresa) SELECT n::text,'Empresa ' || n FROM generate_series(10000,11000) n");
  const run = await startSyncRun(db, actor, { mode: "all" });
  assert.equal(run.total_codes, 1002);
  assert.equal((await pg.query("SELECT id FROM erp_sync_run_items")).rows.length, 1002);
  await assert.rejects(startSyncRun(db, actor, { mode: "selected", codes: [Array.from({length:1001},(_,i)=>String(i+1)).join(',')] }), /no máximo 1.000/);
});

test("authenticated API starts a durable run without release credentials and serves persisted results", async (t) => {
  Object.assign(process.env, {
    DB_HOST: "localhost", DB_PORT: "5432", DB_NAME: "test", DB_USER: "test", DB_PASSWORD: "test",
    DB_RUNTIME_ROLE: "app_runtime", HOST: "localhost", PORT: "3000", PG_POOL_MAX: "1",
    APP_ORIGIN: "http://localhost:3000", AUTH_COOKIE_SECURE: "false", AUTH_SESSION_TTL_SECONDS: "1800",
  });
  const { registerErpSyncRoutes } = await import("../src/routes/erpSync.js");
  const { pg, db } = await setup(); t.after(() => pg.close());
  await pg.query("INSERT INTO profiles(user_id,role,display_name,nome) VALUES ($1,'ADMIN','Admin','Admin')", [actor.id]);
  await pg.query("INSERT INTO app_sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [actor.id, createHash('sha256').update('sync-test-session').digest('hex')]);
  const app = Fastify(); await app.register(cookie); registerErpSyncRoutes(app, db); t.after(() => app.close());
  const headers = { origin: "http://localhost:3000", cookie: "odontoart_session=sync-test-session" };
  const start = await app.inject({ method: "POST", url: "/api/erp-sync/runs", headers, payload: { mode: "all" } });
  assert.equal(start.statusCode, 202, start.body);
  const id = start.json().run.id;
  assert.equal(start.json().run.requested_by_name, "Admin");
  const item = await claimSyncItem(db); assert.ok(item); await applySyncItem(db, item, payload());
  const results = await app.inject({ method: "GET", url: `/api/erp-sync/runs/${id}/items`, headers });
  assert.equal(results.statusCode, 200, results.body);
  assert.equal(results.json().run.status, "completed");
  assert.equal(results.json().items[0].status, "updated");
  assert.equal(results.json().items[0].details, undefined);
  const details = await app.inject({ method: "GET", url: `/api/erp-sync/runs/${id}/items/${item.id}`, headers });
  assert.equal(details.statusCode, 200, details.body);
  assert.equal(details.json().item.details.history[0].valorAtual, 29.7);
  const history = await app.inject({ method: "GET", url: "/api/erp-sync/runs", headers });
  assert.equal(history.json().total, 1);
  await pg.query("UPDATE profiles SET role='SUPERVISOR' WHERE user_id=$1", [actor.id]);
  const denied = await app.inject({ method: "POST", url: "/api/erp-sync/runs", headers, payload: { mode: "all" } });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal((await pg.query("SELECT id FROM erp_sync_runs")).rows.length, 1);
});
