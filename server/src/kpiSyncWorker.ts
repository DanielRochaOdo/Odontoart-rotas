import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { PoolClient } from "pg";
import { config } from "./config.js";
import { createDatabasePool } from "./database.js";

const MOVEMENTS_URL = "https://odontoart.s4e.com.br/v2/api/contratos/movimentacao-vidas";
const COMPANY_URL = "https://odontoart.s4e.com.br/api/empresa/BuscaEmpresas";
const ERP_REQUEST_TIMEOUT_MS = 15_000;
const ITEM_LEASE_SECONDS = 300;
const MAX_PROCESS_ATTEMPTS = 3;
const POLL_INTERVAL_MS = 1_000;
const MONTH_BATCH_SIZE = 5;
const WORKER_CONCURRENCY = Number(process.env.KPI_WORKER_CONCURRENCY);
const odontoartToken = process.env.ODONTOART_TOKEN?.trim();

if (!Number.isInteger(WORKER_CONCURRENCY) || WORKER_CONCURRENCY < 1 || WORKER_CONCURRENCY > 8) {
  throw new Error("KPI_WORKER_CONCURRENCY must be an integer from 1 to 8");
}
if (WORKER_CONCURRENCY > config.PG_POOL_MAX) {
  throw new Error("KPI_WORKER_CONCURRENCY cannot exceed KPI_WORKER_POOL_MAX");
}
if (!odontoartToken) throw new Error("ODONTOART_TOKEN is required by the KPI worker");

type MovementRange = { competence: string; from: string; to: string };
type Movement = { competence: string; entries: number; exits: number; category: string };
type ClaimedItem = {
  id: string;
  run_id: string;
  codigo: string;
  attempts: number;
  worker_id: string;
  started_at: string;
  period_start_date: string;
  period_end_date: string;
};
type AbandonedItem = { id: string; run_id: string; codigo: string; attempts: number };
type ErrorDetails = { stage: string; message: string; httpStatus: number | null; payloadPreview: string | null };

class KpiItemError extends Error {
  constructor(readonly details: ErrorDetails) {
    super(details.message);
    this.name = "KpiItemError";
  }
}

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const normalizeCode = (value: unknown) => String(value ?? "").replace(/\.\d+$/, "").trim();
const normalizedCompanyCodeSql = (column: string) => `regexp_replace(btrim(${column}::text), '\\.[0-9]+$', '')`;

const splitPeriodByCompetence = (from: string, to: string): MovementRange[] => {
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T00:00:00.000Z`);
  const ranges: MovementRange[] = [];
  for (let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)); cursor <= end; cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1))) {
    const monthStart = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), 1));
    const monthEnd = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0));
    const rangeStart = monthStart < start ? start : monthStart;
    const rangeEnd = monthEnd > end ? end : monthEnd;
    ranges.push({
      competence: monthStart.toISOString().slice(0, 10),
      from: rangeStart.toISOString().slice(0, 10),
      to: rangeEnd.toISOString().slice(0, 10),
    });
  }
  return ranges;
};

const readJsonResponse = async (url: URL, stage: string) => {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", "Cache-Control": "no-store" },
      signal: AbortSignal.timeout(ERP_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const details = error !== null && typeof error === "object" ? error as { name?: unknown; code?: unknown } : {};
    const diagnostic = [details.name, details.code]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .join(" ");
    throw new KpiItemError({
      stage,
      message: `ERP request failed at ${stage}${diagnostic ? ` (${diagnostic})` : ""}`,
      httpStatus: null,
      payloadPreview: null,
    });
  }

  const responseText = await response.text().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new KpiItemError({ stage, message: `Could not read ERP response at ${stage}: ${message}`, httpStatus: response.status, payloadPreview: null });
  });
  if (!response.ok) {
    throw new KpiItemError({
      stage,
      message: `ERP returned HTTP ${response.status} at ${stage}`,
      httpStatus: response.status,
      payloadPreview: responseText.slice(0, 500) || null,
    });
  }
  try {
    return JSON.parse(responseText) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new KpiItemError({
      stage,
      message: `ERP returned invalid JSON at ${stage}: ${message}`,
      httpStatus: response.status,
      payloadPreview: responseText.slice(0, 500) || null,
    });
  }
};

const readMovementTotals = (payload: unknown, competence: string): Movement => {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new KpiItemError({ stage: "movement_payload", message: `ERP movement payload is not an object for ${competence}`, httpStatus: 200, payloadPreview: JSON.stringify(payload).slice(0, 500) });
  }
  const total = (payload as Record<string, unknown>).total;
  if (total === null || typeof total !== "object" || Array.isArray(total)) {
    throw new KpiItemError({ stage: "movement_payload", message: `ERP movement totals are missing for ${competence}`, httpStatus: 200, payloadPreview: JSON.stringify(payload).slice(0, 500) });
  }
  const rawEntries = (total as Record<string, unknown>).entradas;
  const rawExits = (total as Record<string, unknown>).saidas;
  const entries = typeof rawEntries === "number" ? rawEntries : Number(String(rawEntries ?? "").trim());
  const exits = typeof rawExits === "number" ? rawExits : Number(String(rawExits ?? "").trim());
  if (!Number.isSafeInteger(entries) || entries < 0 || !Number.isSafeInteger(exits) || exits < 0) {
    throw new KpiItemError({ stage: "movement_payload", message: `ERP movement totals are invalid for ${competence}`, httpStatus: 200, payloadPreview: JSON.stringify(payload).slice(0, 500) });
  }
  return { competence, entries, exits, category: resolveCategory(entries, exits) };
};

const resolveCategory = (entries: number, exits: number) => {
  if (entries === 0 && exits > 0) return "So perda";
  if (entries > 0 && exits === 0) return "So ganho";
  if (entries > exits) return "Crescimento";
  if (exits > entries) return "Queda";
  return "Neutro";
};

const fetchMovement = async (codigo: string, range: MovementRange) => {
  const url = new URL(MOVEMENTS_URL);
  url.searchParams.set("data_inicio", range.from);
  url.searchParams.set("data_fim", range.to);
  url.searchParams.set("codigo_empresa", codigo);
  url.searchParams.set("token", odontoartToken);
  return readMovementTotals(await readJsonResponse(url, "fetch_movements"), range.competence);
};

const fetchAssociatedTotal = async (codigo: string) => {
  const url = new URL(COMPANY_URL);
  url.searchParams.set("token", odontoartToken);
  url.searchParams.set("empresaId", codigo);
  const payload = await readJsonResponse(url, "fetch_associado_total");
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new KpiItemError({ stage: "fetch_associado_total", message: "ERP company response is not an object", httpStatus: 200, payloadPreview: JSON.stringify(payload).slice(0, 500) });
  }
  const records = (payload as Record<string, unknown>).dados;
  if (!Array.isArray(records)) {
    throw new KpiItemError({ stage: "fetch_associado_total", message: "ERP company response does not contain a dados array", httpStatus: 200, payloadPreview: JSON.stringify(payload).slice(0, 500) });
  }
  const exactMatches = records.filter((record) => record !== null && typeof record === "object" && normalizeCode((record as Record<string, unknown>).Id) === codigo);
  if (exactMatches.length !== 1) {
    throw new KpiItemError({ stage: "fetch_associado_total", message: `ERP returned ${exactMatches.length} exact company matches for code ${codigo}`, httpStatus: 200, payloadPreview: JSON.stringify(payload).slice(0, 500) });
  }
  const company = exactMatches[0] as Record<string, unknown>;
  const rawTotal = company.AssociadoTotal;
  const total = typeof rawTotal === "number" ? rawTotal : Number(String(rawTotal ?? "").trim());
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new KpiItemError({ stage: "fetch_associado_total", message: `ERP AssociadoTotal is invalid for code ${codigo}`, httpStatus: 200, payloadPreview: JSON.stringify(payload).slice(0, 500) });
  }
  const rawName = company.NomeFantazia ?? company.NomeFantasia ?? company.RazaoSocial;
  const companyName = typeof rawName === "string" && rawName.trim() ? rawName.trim() : null;
  return { total, companyName };
};

const completeRunItem = async (client: PoolClient, item: Pick<ClaimedItem, "id" | "run_id">, failed: boolean, changed: boolean) => {
  const result = await client.query(
    `UPDATE public.kpi_sync_runs
     SET processed_codes = processed_codes + 1,
         remaining_codes = remaining_codes - 1,
         failed_codes = failed_codes + $2::integer,
         changed_codes = changed_codes + $3::integer,
         last_progress_at = now(),
         status = CASE WHEN remaining_codes = 1
           THEN CASE WHEN failed_codes + $2::integer > 0 THEN 'failed' ELSE 'success' END
           ELSE status END,
         finished_at = CASE WHEN remaining_codes = 1 THEN now() ELSE finished_at END,
         error_message = CASE WHEN remaining_codes = 1 AND failed_codes + $2::integer > 0
           THEN format('%s company code(s) failed; inspect kpi_sync_run_errors.', failed_codes + $2::integer)
           ELSE error_message END,
         current_code = CASE WHEN remaining_codes = 1 THEN NULL ELSE current_code END,
         current_stage = CASE WHEN remaining_codes = 1 THEN NULL ELSE current_stage END,
         current_code_started_at = CASE WHEN remaining_codes = 1 THEN NULL ELSE current_code_started_at END,
         current_attempt = CASE WHEN remaining_codes = 1 THEN NULL ELSE current_attempt END
     WHERE id = $1::uuid AND status = 'running' AND remaining_codes > 0`,
    [item.run_id, failed ? 1 : 0, changed ? 1 : 0],
  );
  if (result.rowCount !== 1) throw new Error(`KPI run ${item.run_id} could not advance after item ${item.id} completed`);
};

const claimItems = async (database: ReturnType<typeof createDatabasePool>, workerId: string) => {
  const client = await database.connect();
  let open = false;
  try {
    await client.query("BEGIN");
    open = true;
    const activeRun = await client.query<{ id: string }>(
      "SELECT id FROM public.kpi_sync_runs WHERE status = 'running' ORDER BY started_at, id LIMIT 1 FOR UPDATE SKIP LOCKED",
    );
    const runId = activeRun.rows[0]?.id;
    if (!runId) {
      await client.query("COMMIT");
      open = false;
      return [] as ClaimedItem[];
    }

    const exhausted = await client.query<AbandonedItem>(
      `SELECT id, run_id, codigo, attempts
       FROM public.kpi_sync_run_items
       WHERE run_id = $1::uuid AND status = 'processing'
         AND attempts >= $2
         AND COALESCE(heartbeat_at, claimed_at) < now() - make_interval(secs => $3)
       ORDER BY heartbeat_at, id
       FOR UPDATE SKIP LOCKED`,
      [runId, MAX_PROCESS_ATTEMPTS, ITEM_LEASE_SECONDS],
    );
    for (const item of exhausted.rows) {
      const message = `KPI worker lease expired ${MAX_PROCESS_ATTEMPTS} times; item was marked failed instead of being replayed again.`;
      await client.query(
        `INSERT INTO public.kpi_sync_run_errors (sync_run_id, codigo, stage, error_message)
         VALUES ($1::uuid, $2, 'worker_lease_expired', $3)`,
        [runId, item.codigo, message],
      );
      const marked = await client.query(
        `UPDATE public.kpi_sync_run_items
         SET status = 'failed', finished_at = now(), worker_id = NULL,
             last_error = $2, error_code = 'worker_lease_expired', updated_at = now()
         WHERE id = $1::uuid AND status = 'processing'`,
        [item.id, message],
      );
      if (marked.rowCount === 1) await completeRunItem(client, item, true, false);
    }

    const claimed = await client.query<ClaimedItem>(
      `WITH candidates AS (
         SELECT item.id
         FROM public.kpi_sync_run_items item
         WHERE item.run_id = $1::uuid
           AND (
             item.status = 'pending'
             OR (item.status = 'processing'
                 AND item.attempts < $3
                 AND COALESCE(item.heartbeat_at, item.claimed_at) < now() - make_interval(secs => $4))
           )
         ORDER BY item.created_at, item.id
         FOR UPDATE SKIP LOCKED
         LIMIT $2
       )
       UPDATE public.kpi_sync_run_items item
       SET status = 'processing', worker_id = $5,
           claimed_at = now(), heartbeat_at = now(),
           started_at = COALESCE(item.started_at, now()),
           attempts = item.attempts + 1, updated_at = now()
       FROM candidates, public.kpi_sync_runs run
       WHERE item.id = candidates.id AND run.id = item.run_id
      RETURNING item.id, item.run_id, item.codigo, item.attempts, item.worker_id,
                item.started_at::text,
                 run.period_start_date::text, run.period_end_date::text`,
      [runId, WORKER_CONCURRENCY, MAX_PROCESS_ATTEMPTS, ITEM_LEASE_SECONDS, workerId],
    );
    for (const item of claimed.rows) {
      await client.query(
        `UPDATE public.kpi_sync_runs
         SET current_code = $2, current_stage = 'fetch_erp', current_code_started_at = now(),
             current_attempt = $3, last_progress_at = now()
         WHERE id = $1::uuid AND status = 'running'`,
        [runId, item.codigo, item.attempts],
      );
    }
    await client.query("COMMIT");
    open = false;
    return claimed.rows;
  } catch (error) {
    if (open) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "KPI item claim failed and its transaction could not be rolled back");
      }
    }
    throw error;
  } finally {
    client.release();
  }
};

const recordFailure = async (database: ReturnType<typeof createDatabasePool>, item: ClaimedItem, failure: ErrorDetails) => {
  const client = await database.connect();
  let open = false;
  try {
    await client.query("BEGIN");
    open = true;
    const run = await client.query<{ status: string }>(
      "SELECT status FROM public.kpi_sync_runs WHERE id = $1::uuid FOR UPDATE",
      [item.run_id],
    );
    if (run.rows[0]?.status !== "running") {
      await client.query("ROLLBACK");
      open = false;
      return;
    }
    const marked = await client.query(
      `UPDATE public.kpi_sync_run_items
       SET status = 'failed', finished_at = now(), worker_id = NULL,
           last_error = $2, error_code = $3, duration_ms = NULL, updated_at = now()
       WHERE id = $1::uuid AND status = 'processing' AND worker_id = $4`,
      [item.id, failure.message, failure.stage, item.worker_id],
    );
    if (marked.rowCount !== 1) {
      await client.query("ROLLBACK");
      open = false;
      return;
    }
    await client.query(
      `INSERT INTO public.kpi_sync_run_errors
         (sync_run_id, codigo, stage, error_message, http_status, payload_preview)
       VALUES ($1::uuid, $2, $3, $4, $5, $6)`,
      [item.run_id, item.codigo, failure.stage, failure.message, failure.httpStatus, failure.payloadPreview],
    );
    await completeRunItem(client, item, true, false);
    await client.query("COMMIT");
    open = false;
    process.stderr.write(`${JSON.stringify({ event: "kpi_item_failed", run_id: item.run_id, code: item.codigo, stage: failure.stage, message: failure.message })}\n`);
  } catch (error) {
    if (open) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `KPI failure record for ${item.codigo} failed and its transaction could not be rolled back`);
      }
    }
    throw new Error(`Could not persist KPI failure for run ${item.run_id}, company code ${item.codigo}`, { cause: error });
  } finally {
    client.release();
  }
};

const persistSuccess = async (
  database: ReturnType<typeof createDatabasePool>,
  item: ClaimedItem,
  workerId: string,
  companyName: string | null,
  associatedTotal: number,
  movements: Movement[],
  durationMs: number,
) => {
  const client = await database.connect();
  let open = false;
  try {
    await client.query("BEGIN");
    open = true;
    const run = await client.query<{ status: string }>(
      "SELECT status FROM public.kpi_sync_runs WHERE id = $1::uuid FOR UPDATE",
      [item.run_id],
    );
    if (run.rows[0]?.status !== "running") {
      await client.query("ROLLBACK");
      open = false;
      return;
    }
    const lockedItem = await client.query(
      "SELECT id FROM public.kpi_sync_run_items WHERE id = $1::uuid AND status = 'processing' AND worker_id = $2 FOR UPDATE",
      [item.id, workerId],
    );
    if (lockedItem.rowCount !== 1) {
      await client.query("ROLLBACK");
      open = false;
      return;
    }

    const allEntries = movements.reduce((sum, movement) => sum + movement.entries, 0);
    const allExits = movements.reduce((sum, movement) => sum + movement.exits, 0);
    const category = resolveCategory(allEntries, allExits);
    const updatedCompanies = await client.query(
      `UPDATE public.empresas
       SET vidas_qtde = $2::numeric, categoria = $3, updated_at = now()
       WHERE ${normalizedCompanyCodeSql("codigo")} = $1
         AND (vidas_qtde IS DISTINCT FROM $2::numeric OR categoria IS DISTINCT FROM $3)`,
      [item.codigo, associatedTotal, category],
    );
    const companyCount = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.empresas WHERE ${normalizedCompanyCodeSql("codigo")} = $1`,
      [item.codigo],
    );
    if (Number(companyCount.rows[0]?.count) === 0) {
      throw new Error(`Company code ${item.codigo} disappeared before KPI values could be persisted`);
    }

    for (const movement of movements) {
      await client.query(
        `INSERT INTO public.kpi_movimentos_mensais
           (codigo, empresa, competencia, entradas, saidas, categoria, sync_run_id, consultado_em, updated_at)
         VALUES ($1, $2, $3::date, $4, $5, $6, $7::uuid, now(), now())
         ON CONFLICT (codigo, competencia) DO UPDATE
         SET empresa = EXCLUDED.empresa, entradas = EXCLUDED.entradas, saidas = EXCLUDED.saidas,
             categoria = EXCLUDED.categoria, sync_run_id = EXCLUDED.sync_run_id,
             consultado_em = EXCLUDED.consultado_em, updated_at = now()
         WHERE (kpi_movimentos_mensais.empresa, kpi_movimentos_mensais.entradas,
                kpi_movimentos_mensais.saidas, kpi_movimentos_mensais.categoria)
           IS DISTINCT FROM (EXCLUDED.empresa, EXCLUDED.entradas, EXCLUDED.saidas, EXCLUDED.categoria)`,
        [item.codigo, companyName, movement.competence, movement.entries, movement.exits, movement.category, item.run_id],
      );
    }

    const changed = allEntries > 0 || allExits > 0;
    const finalized = await client.query(
      `UPDATE public.kpi_sync_run_items
       SET status = 'completed', finished_at = now(), worker_id = NULL,
           changed = $3, kpi_status = 'ok',
           received_value = $4::jsonb, duration_ms = $5, updated_at = now()
       WHERE id = $1::uuid AND status = 'processing' AND worker_id = $2`,
      [item.id, workerId, changed, JSON.stringify({ code: item.codigo, entries: allEntries, exits: allExits, associado_total: associatedTotal, competencias: movements.length, empresa_rows_updated: updatedCompanies.rowCount }), durationMs],
    );
    if (finalized.rowCount !== 1) throw new Error(`KPI item ${item.id} lost its worker claim before commit`);
    await completeRunItem(client, item, false, changed);
    await client.query("COMMIT");
    open = false;
  } catch (error) {
    if (open) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `KPI success transaction for ${item.codigo} failed and could not be rolled back`);
      }
    }
    throw error;
  } finally {
    client.release();
  }
};

const processItem = async (database: ReturnType<typeof createDatabasePool>, item: ClaimedItem, workerId: string) => {
  const startedAt = Date.now();
  try {
    const activeRun = await database.query<{ active: boolean }>(
      "SELECT status = 'running' AS active FROM public.kpi_sync_runs WHERE id = $1::uuid",
      [item.run_id],
    );
    const runState = activeRun.rows[0];
    if (!runState) throw new Error(`KPI run ${item.run_id} disappeared after item ${item.id} was claimed`);
    if (!runState.active) return;
    const associatedTotalPromise = fetchAssociatedTotal(item.codigo);
    const ranges = splitPeriodByCompetence(item.period_start_date, item.period_end_date);
    const movementsPromise = (async () => {
      const movements: Movement[] = [];
      for (let start = 0; start < ranges.length; start += MONTH_BATCH_SIZE) {
        const batch = ranges.slice(start, start + MONTH_BATCH_SIZE);
        movements.push(...await Promise.all(batch.map((range) => fetchMovement(item.codigo, range))));
        await database.query(
          `UPDATE public.kpi_sync_run_items SET heartbeat_at = now(), updated_at = now()
           WHERE id = $1::uuid AND status = 'processing' AND worker_id = $2`,
          [item.id, workerId],
        );
      }
      return movements;
    })();
    const [{ companyName, total: associatedTotal }, movements] = await Promise.all([associatedTotalPromise, movementsPromise]);
    await persistSuccess(database, item, workerId, companyName, associatedTotal, movements, Date.now() - startedAt);
  } catch (error) {
    if (!(error instanceof KpiItemError)) throw error;
    await recordFailure(database, item, error.details);
  }
};

const createWorkerPool = () => {
  const pool = createDatabasePool(config.PG_POOL_MAX, "odontoart-kpi-worker");
  return pool;
};

const run = async () => {
  const database = createWorkerPool();
  const workerId = `${hostname()}:${process.pid}:${randomUUID()}`;
  let stopping = false;
  const requestStop = (signal: NodeJS.Signals) => {
    process.stdout.write(`${JSON.stringify({ event: "kpi_worker_stopping", signal, worker_id: workerId })}\n`);
    stopping = true;
  };
  process.once("SIGTERM", requestStop);
  process.once("SIGINT", requestStop);
  process.stdout.write(`${JSON.stringify({ event: "kpi_worker_started", worker_id: workerId, concurrency: WORKER_CONCURRENCY })}\n`);

  try {
    while (!stopping) {
      const claimed = await claimItems(database, workerId);
      if (claimed.length === 0) {
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      const results = await Promise.allSettled(claimed.map((item) => processItem(database, item, workerId)));
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failures.length > 0) throw new AggregateError(failures.map(({ reason }) => reason), "KPI worker failed while processing claimed items");
    }
  } finally {
    await database.end();
  }
};

run().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({ event: "kpi_worker_fatal", error: error instanceof Error ? error.stack ?? error.message : String(error) })}\n`);
  process.exitCode = 1;
});
