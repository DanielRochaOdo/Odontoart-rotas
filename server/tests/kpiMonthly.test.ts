import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Pool, PoolClient } from "pg";
import { readKpiCount, resolveKpiCategory, splitPeriodByCompetence } from "../src/kpiDomain.js";
import { persistKpiMonthlyResults, readKpiMonthlyDashboard } from "../src/kpiMonthly.js";

test("ranges split at real month boundaries, preserve partial endpoints and handle leap years", () => {
  assert.deepEqual(splitPeriodByCompetence("2026-01-01", "2026-04-15"), [
    { competence: "2026-01-01", from: "2026-01-01", to: "2026-01-31" },
    { competence: "2026-02-01", from: "2026-02-01", to: "2026-02-28" },
    { competence: "2026-03-01", from: "2026-03-01", to: "2026-03-31" },
    { competence: "2026-04-01", from: "2026-04-01", to: "2026-04-15" },
  ]);
  assert.deepEqual(splitPeriodByCompetence("2027-12-20", "2028-02-29").map(row => [row.from, row.to]), [
    ["2027-12-20", "2027-12-31"], ["2028-01-01", "2028-01-31"], ["2028-02-01", "2028-02-29"],
  ]);
  assert.throws(() => splitPeriodByCompetence("2026-02-29", "2026-03-01"), /Invalid KPI period/);
  assert.throws(() => splitPeriodByCompetence("2026-02-01", "2026-01-01"), /Invalid KPI period/);
});

test("missing or invalid counts cannot become a confirmed zero", () => {
  for (const value of [null, undefined, "", "  ", true, [], {}, -1, 1.5, "bad", Infinity]) assert.equal(readKpiCount(value), null);
  assert.equal(readKpiCount(0), 0);
  assert.equal(readKpiCount("12"), 12);
  assert.deepEqual([[0, 2], [1, 2], [3, 2], [3, 0], [0, 0], [2, 2]].map(([a, b]) => resolveKpiCategory(a, b)),
    ["So perda", "Queda", "Crescimento", "So ganho", "Neutro", "Neutro"]);
});

const setup = async () => {
  const pg = new PGlite();
  for (const name of ["001_initial_schema.sql", "015_native_kpi_sync.sql", "021_kpi_monthly_periods.sql"]) {
    await pg.exec(`BEGIN; ${await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8")} COMMIT;`);
  }
  const query = async (sql: string, params?: unknown[]) => { const result = await pg.query(sql, params); return { rows: result.rows, rowCount: result.fields.length ? result.rows.length : result.affectedRows }; };
  const db = { query } as unknown as Pool & PoolClient;
  await pg.exec("INSERT INTO empresas(codigo,empresa,vidas_qtde,categoria) VALUES ('100','Matriz',10,'Neutro'),('100','Filial',10,'Neutro'),('200','Outra empresa',20,'Neutro')");
  let sequence = 0;
  const run = async (from: string, to: string, started = "2026-12-09T12:00:00Z", total = 2, status = "success") => {
    const id = `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
    await pg.query("INSERT INTO kpi_sync_runs(id,source,status,period_start_date,period_end_date,started_at,finished_at,total_codes) VALUES($1,'manual_sync',$2,$3,$4,$5,$5,$6)", [id, status, from, to, started, total]);
    return id;
  };
  const save = async (id: string, from: string, to: string, entries: number, exits: number, codigo = "100") => {
    await pg.exec("BEGIN");
    await persistKpiMonthlyResults(db, { codigo, runId: id, companyName: `ERP ${codigo}`, associatedTotal: 100, movements: splitPeriodByCompetence(from, to).map(range => ({ ...range, entries, exits, category: resolveKpiCategory(entries, exits) })) });
    await pg.exec("COMMIT");
  };
  return { pg, db, run, save };
};

test("same-month results replace, older months preserve current category, branches do not duplicate codes", async t => {
  const { pg, db, run, save } = await setup(); t.after(() => pg.close());
  const first = await run("2026-12-01", "2026-12-10"); await save(first, "2026-12-01", "2026-12-10", 10, 2);
  const second = await run("2026-12-01", "2026-12-15"); await save(second, "2026-12-01", "2026-12-15", 15, 4);
  const older = await run("2026-03-01", "2026-03-31"); await save(older, "2026-03-01", "2026-03-31", 0, 8);
  assert.deepEqual((await pg.query("SELECT categoria FROM empresas WHERE codigo='100'")).rows, [{categoria:"Crescimento"},{categoria:"Crescimento"}]);
  assert.deepEqual((await pg.query("SELECT entradas,saidas,period_end_date::text FROM kpi_movimentos_mensais WHERE codigo='100' AND competencia='2026-12-01'")).rows,
    [{entradas:15,saidas:4,period_end_date:"2026-12-15"}]);
  const equal = await run("2026-12-01", "2026-12-15"); await save(equal, "2026-12-01", "2026-12-15", 15, 4);
  assert.equal((await pg.query<{ sync_run_id: string }>("SELECT sync_run_id FROM kpi_movimentos_mensais WHERE codigo='100' AND competencia='2026-12-01'")).rows[0].sync_run_id, equal);
  await save(equal, "2026-12-01", "2026-12-15", 0, 0, "200");
  const dashboard = await readKpiMonthlyDashboard(db, "2026-12-01");
  assert.equal(dashboard.rows.length, 2);
  assert.equal(dashboard.rows[0].entradas, 15);
  assert.equal(dashboard.months.length, 12);
  assert.deepEqual(dashboard.months.filter((row: { codigos: number }) => row.codigos > 0).map((row: Record<string, unknown>) => [row.competencia,row.codigos,row.entradas,row.saidas,row.crescimento,row.neutro]),
    [["2026-03-01",1,0,8,0,0],["2026-12-01",2,15,4,1,1]]);
  assert.equal(dashboard.months[0].entradas, null);
  assert.equal(dashboard.months[0].neutro, null);
  assert.equal(dashboard.months[11].parcial, true);
  const next = await run("2027-01-01", "2027-01-31"); await save(next, "2027-01-01", "2027-01-31", 0, 2);
  assert.deepEqual((await pg.query("SELECT categoria FROM empresas WHERE codigo='100'")).rows, [{categoria:"So perda"},{categoria:"So perda"}]);
  await save(equal, "2026-12-01", "2026-12-15", 30, 0);
  assert.equal((await pg.query<{categoria:string}>("SELECT categoria FROM empresas WHERE codigo='100' LIMIT 1")).rows[0].categoria, "So perda");
});

test("multi-month sync persists each month and uses only newest month's category", async t => {
  const { pg, db, run } = await setup(); t.after(() => pg.close());
  const id = await run("2026-01-01", "2026-04-15");
  await persistKpiMonthlyResults(db, {codigo:"100",runId:id,companyName:"Empresa",associatedTotal:100,
    movements: splitPeriodByCompetence("2026-01-01", "2026-04-15").map((range,index) => ({...range,entries:index===3?0:100,exits:index===3?5:0,category:index===3?"So perda":"So ganho"}))});
  const dashboard = await readKpiMonthlyDashboard(db, "2026-04-01");
  assert.equal(dashboard.rows[0].entradas, 0); assert.equal(dashboard.rows[0].saidas, 5);
  assert.equal((await pg.query<{categoria:string}>("SELECT categoria FROM empresas WHERE codigo='100' LIMIT 1")).rows[0].categoria, "So perda");
  assert.equal(dashboard.months[8].competencia, "2026-01-01");
  assert.equal(dashboard.months[8].parcial, false);
  assert.equal(dashboard.months[11].parcial, true);
});

test("lives use latest complete observed monthly reading, deduplicate codes and never backdate current totals", async t => {
  const { pg, db, run } = await setup(); t.after(() => pg.close());
  const record = async (runId: string, at: string, values: Array<number | null>, status = "completed") => {
    for (const [index, value] of values.entries()) await pg.query("INSERT INTO kpi_sync_run_items(run_id,codigo,status,finished_at,received_value) VALUES ($1,$2,$3,$4,$5::jsonb)",
      [runId,String((index+1)*100),status,at,JSON.stringify(value === null ? {} : {associado_total:value})]);
  };
  const first = await run("2026-12-01", "2026-12-02", "2026-12-02T14:00:00Z"); await record(first,"2026-12-02T14:30:00Z",[100,20]);
  const second = await run("2026-12-01", "2026-12-03", "2026-12-03T14:00:00Z"); await record(second,"2026-12-03T14:30:00Z",[110,25]);
  let dashboard = await readKpiMonthlyDashboard(db,"2026-12-01");
  assert.equal(dashboard.months[11].total_vidas,135);
  assert.equal(dashboard.months[0].total_vidas,null);
  const failed = await run("2026-12-01","2026-12-04","2026-12-04T14:00:00Z",2,"failed"); await record(failed,"2026-12-04T14:30:00Z",[500,500]);
  const incomplete = await run("2026-12-01","2026-12-05","2026-12-05T14:00:00Z"); await record(incomplete,"2026-12-05T14:30:00Z",[500]);
  const invalid = await run("2026-12-01","2026-12-06","2026-12-06T14:00:00Z"); await record(invalid,"2026-12-06T14:30:00Z",[500,null]);
  dashboard = await readKpiMonthlyDashboard(db,"2026-12-01"); assert.equal(dashboard.months[11].total_vidas,135);
  const historical = await run("2026-01-01","2026-01-31","2026-12-09T14:00:00Z"); await record(historical,"2026-12-09T14:30:00Z",[90,10]);
  dashboard = await readKpiMonthlyDashboard(db,"2026-12-01");
  assert.equal(dashboard.months[11].total_vidas,100); assert.equal(dashboard.months[0].total_vidas,null);
  const january = await readKpiMonthlyDashboard(db,"2026-01-01");
  assert.equal(january.months[0].competencia,"2025-02-01");
  assert.ok(january.months.every((row: {total_vidas:number|null}) => row.total_vidas===null));
  const boundary = await run("2027-01-01","2027-01-01","2027-01-01T01:00:00Z"); await record(boundary,"2027-01-01T01:30:00Z",[80,10]);
  dashboard = await readKpiMonthlyDashboard(db,"2026-12-01"); assert.equal(dashboard.months[11].total_vidas,90);
});

test("monthly dashboard API enforces session, roles and month validation and isolates run results", async t => {
  Object.assign(process.env, { DB_HOST:"localhost", DB_PORT:"5432", DB_NAME:"test", DB_USER:"test", DB_PASSWORD:"test",
    DB_RUNTIME_ROLE:"app_runtime", HOST:"localhost", PORT:"3000", PG_POOL_MAX:"1", APP_ORIGIN:"http://localhost:3000",
    AUTH_COOKIE_SECURE:"false", AUTH_SESSION_TTL_SECONDS:"1800" });
  const { default: Fastify } = await import("fastify");
  const { default: cookie } = await import("@fastify/cookie");
  const { registerKpiSyncRoutes } = await import("../src/routes/kpiSync.js");
  const { pg, db, run, save } = await setup(); t.after(() => pg.close());
  let role = "SUPERVISOR";
  const guarded = {query: async (sql: string, params: unknown[]) => sql.includes("FROM app_sessions")
    ? {rows:[{id:"00000000-0000-4000-8000-000000000099",profile_id:"00000000-0000-4000-8000-000000000099",role,email:"test@example.invalid",is_inactive:false}]}
    : db.query(sql,params)} as unknown as Pool;
  const app = Fastify(); t.after(() => app.close()); await app.register(cookie); registerKpiSyncRoutes(app,guarded);
  const url = "/api/kpi/monthly-dashboard?competence=2026-12-01";
  assert.equal((await app.inject({url})).statusCode,401);
  const headers = {cookie:"odontoart_session=test"};
  role = "VENDEDOR"; assert.equal((await app.inject({url,headers})).statusCode,403);
  for (role of ["ADMIN","SUPERVISOR","ASSISTENTE"]) {
    const response = await app.inject({url,headers}); assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().data.months.length,12);
  }
  for (const query of ["competence=2026-12-15","competence=2026-02-30","competence=bad","competence=2026-12-01&unexpected=1"]) {
    assert.equal((await app.inject({url:`/api/kpi/monthly-dashboard?${query}`,headers})).statusCode,400);
  }
  const december = await run("2026-12-01","2026-12-31"); await save(december,"2026-12-01","2026-12-31",10,2);
  const march = await run("2026-03-01","2026-03-31"); await save(march,"2026-03-01","2026-03-31",1,4);
  await pg.query("INSERT INTO kpi_sync_run_items(run_id,codigo,status) VALUES ($1,'100','completed')",[march]);
  const rows = await app.inject({url:`/api/kpi/sync-runs/${march}/movement-rows`,headers});
  assert.equal(rows.statusCode,200,rows.body); assert.equal(rows.json().data.length,1);
  assert.equal(rows.json().data[0].competencia,"2026-03-01");
  assert.equal(rows.json().data[0].entradas,1);
});

test("migration records known historical ranges and leaves untraceable coverage unknown", async t => {
  const pg = new PGlite(); t.after(() => pg.close());
  for (const name of ["001_initial_schema.sql","015_native_kpi_sync.sql"]) await pg.exec(await readFile(new URL(`../migrations/${name}`,import.meta.url),"utf8"));
  await pg.exec(`INSERT INTO kpi_sync_runs(id,source,status,period_start_date,period_end_date)
    VALUES ('00000000-0000-4000-8000-000000000001','manual_sync','success','2026-01-01','2026-04-15');
    INSERT INTO kpi_movimentos_mensais(codigo,competencia,entradas,saidas,categoria,sync_run_id)
    VALUES ('100','2026-01-01',0,0,'Neutro','00000000-0000-4000-8000-000000000001'),
           ('100','2026-04-01',1,0,'So ganho','00000000-0000-4000-8000-000000000001'),
           ('100','2026-05-01',1,0,'So ganho',NULL);`);
  await pg.exec(await readFile(new URL("../migrations/021_kpi_monthly_periods.sql",import.meta.url),"utf8"));
  assert.deepEqual((await pg.query("SELECT period_start_date::text,period_end_date::text FROM kpi_movimentos_mensais ORDER BY competencia")).rows,
    [{period_start_date:"2026-01-01",period_end_date:"2026-01-31"},{period_start_date:"2026-04-01",period_end_date:"2026-04-15"},{period_start_date:null,period_end_date:null}]);
});
