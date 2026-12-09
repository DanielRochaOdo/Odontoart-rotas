import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { withTransaction, withRepeatableReadTransaction } from "./transaction.js";
import { erpUnitFields, normalizeErpSyncValue, parseErpSyncCodes, prepareErpCompany, type ErpSyncField } from "./erpSyncDomain.js";
import type { OdontoartReajuste } from "./erpPlans.js";
import type { SyncItemDetails, SyncRun, SyncScope, SyncStartRequest } from "./erpSyncTypes.js";

type Database = Pool | PoolClient;
export class SyncRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export type SyncWorkItem = {
  id: string; run_id: string; codigo: string; company_ids: string[];
  requested_by: string | null; requested_by_name: string;
};

export const writeSyncLog = async (db: Database, userId: string | null, action: string, status: string, details: unknown) => {
  await db.query(`INSERT INTO public.erp_sync_manual_logs (user_id, action, status, details) VALUES ($1::uuid, $2, $3, $4::jsonb)`, [userId, action, status, JSON.stringify(details)]);
};

export const getSyncScope = async (db: Database): Promise<SyncScope> => {
  const result = await db.query<SyncScope>(`
    SELECT count(DISTINCT nullif(btrim(codigo), ''))::int AS unique_codes,
           count(*) FILTER (WHERE nullif(btrim(codigo), '') IS NOT NULL)::int AS linked_companies,
           count(*) FILTER (WHERE nullif(btrim(codigo), '') IS NULL)::int AS companies_without_code
    FROM public.empresas WHERE deleted_at IS NULL`);
  return result.rows[0];
};

export const runQuery = `SELECT r.*, s.* FROM public.erp_sync_runs r CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE status NOT IN ('pending', 'processing'))::int AS processed_codes,
    count(*) FILTER (WHERE status = 'updated')::int AS updated,
    count(*) FILTER (WHERE status = 'no_changes')::int AS no_changes,
    count(*) FILTER (WHERE status = 'failed')::int AS failed,
    count(*) FILTER (WHERE status = 'erp_not_found')::int AS erp_not_found,
    count(*) FILTER (WHERE status = 'local_not_found')::int AS local_not_found,
    count(*) FILTER (WHERE warning_count > 0)::int AS warning_codes,
    coalesce(sum(updated_companies), 0)::int AS updated_companies,
    coalesce(sum(changed_adjustments), 0)::int AS changed_adjustments
  FROM public.erp_sync_run_items WHERE run_id = r.id
) s`;

export const getSyncRun = async (db: Database, id: string) => {
  const result = await db.query<SyncRun>(`${runQuery} WHERE r.id = $1::uuid`, [id]);
  if (!result.rows[0]) throw new SyncRequestError(404, "SYNC_RUN_NOT_FOUND", "Execução não encontrada.");
  return result.rows[0];
};

export const startSyncRun = async (db: Pool, actor: { id: string; name: string }, request: SyncStartRequest) => {
  try {
    return await withRepeatableReadTransaction(db, async (client) => {
      let codes: string[] | null = null;
      if (request.mode === "selected") {
        codes = parseErpSyncCodes(request.codes);
        if (!codes.length) throw new SyncRequestError(400, "SYNC_EMPTY_SELECTION", "Informe pelo menos um código.");
        if (codes.length > 1000) throw new SyncRequestError(400, "SYNC_SELECTION_TOO_LARGE", "Informe no máximo 1.000 códigos na seleção. Use Sincronizar todas para a base completa.");
      }
      if (request.mode === "retry") {
        const source = await getSyncRun(client, request.source_run_id);
        if (source.status === "running") throw new SyncRequestError(409, "SYNC_RUN_ACTIVE", "Aguarde a conclusão da execução antes de reprocessar falhas.");
        const failed = await client.query<{ codigo: string }>(`SELECT codigo FROM public.erp_sync_run_items WHERE run_id = $1::uuid AND status IN ('failed', 'local_not_found') ORDER BY codigo`, [source.id]);
        codes = failed.rows.map((row) => row.codigo);
        if (!codes.length) throw new SyncRequestError(400, "SYNC_NO_FAILURES", "Essa execução não possui falhas para reprocessar.");
      }
      const scope = await getSyncScope(client);
      const inserted = await client.query<{ id: string }>(`
        INSERT INTO public.erp_sync_runs (mode, source_run_id, requested_by, requested_by_name, companies_without_code)
        VALUES ($1, $2::uuid, $3::uuid, $4, $5) RETURNING id`,
      [request.mode, request.mode === "retry" ? request.source_run_id : null, actor.id, actor.name, scope.companies_without_code]);
      const runId = inserted.rows[0].id;
      await client.query(`
        WITH selection AS (
          SELECT DISTINCT btrim(codigo) AS codigo FROM public.empresas
          WHERE $2::text[] IS NULL AND deleted_at IS NULL AND nullif(btrim(codigo), '') IS NOT NULL
          UNION SELECT unnest($2::text[])
        )
        INSERT INTO public.erp_sync_run_items (run_id, codigo, company_ids, company_name)
        SELECT $1::uuid, s.codigo,
          coalesce(array_agg(e.id ORDER BY e.created_at, e.id) FILTER (WHERE e.id IS NOT NULL), '{}'::uuid[]),
          (array_agg(e.empresa ORDER BY e.created_at, e.id))[1]
        FROM selection s LEFT JOIN public.empresas e ON btrim(e.codigo) = s.codigo AND e.deleted_at IS NULL
        GROUP BY s.codigo`, [runId, codes]);
      const totals = await client.query<{ total: number; companies: number }>(`SELECT count(*)::int AS total, coalesce(sum(cardinality(company_ids)), 0)::int AS companies FROM public.erp_sync_run_items WHERE run_id = $1::uuid`, [runId]);
      if (!totals.rows[0].total) throw new SyncRequestError(400, "SYNC_EMPTY_SCOPE", "Nenhuma empresa com código foi encontrada para sincronizar.");
      await client.query(`UPDATE public.erp_sync_runs SET total_codes = $2, total_companies = $3 WHERE id = $1::uuid`, [runId, totals.rows[0].total, totals.rows[0].companies]);
      await writeSyncLog(client, actor.id, "start", "success", { run_id: runId, mode: request.mode, total_codes: totals.rows[0].total });
      return getSyncRun(client, runId);
    });
  } catch (error) {
    if (error && typeof error === "object" && "constraint" in error && error.constraint === "erp_sync_runs_single_active_idx") throw new SyncRequestError(409, "SYNC_RUN_ACTIVE", "Já existe uma sincronização em andamento. Acompanhe a execução atual.");
    throw error;
  }
};

const finishRun = async (client: PoolClient, runId: string) => {
  await client.query(`UPDATE public.erp_sync_runs r SET last_progress_at = now(),
    status = CASE WHEN EXISTS (SELECT 1 FROM public.erp_sync_run_items WHERE run_id = r.id AND status IN ('pending', 'processing')) THEN 'running'
      WHEN EXISTS (SELECT 1 FROM public.erp_sync_run_items WHERE run_id = r.id AND status IN ('failed', 'erp_not_found', 'local_not_found')) THEN 'completed_with_errors' ELSE 'completed' END,
    finished_at = CASE WHEN EXISTS (SELECT 1 FROM public.erp_sync_run_items WHERE run_id = r.id AND status IN ('pending', 'processing')) THEN NULL ELSE now() END
    WHERE r.id = $1::uuid AND r.status = 'running'`, [runId]);
};

// Called only while holding the exclusive worker advisory lock. Interrupted
// codes fail visibly; no ERP requests are replayed without the user's retry.
export const recoverInterruptedSync = async (db: Pool) => withTransaction(db, async (client) => {
  const interrupted = await client.query<{ run_id: string; codigo: string }>(`UPDATE public.erp_sync_run_items SET status = 'failed', finished_at = now(), error_message = 'Processamento interrompido pelo reinício do servidor. Use Reprocessar falhas.' WHERE status = 'processing' RETURNING run_id, codigo`);
  for (const runId of new Set(interrupted.rows.map((row) => row.run_id))) {
    await writeSyncLog(client, null, "interrupted", "error", { run_id: runId, codes: interrupted.rows.filter((row) => row.run_id === runId).map((row) => row.codigo) });
    await finishRun(client, runId);
  }
  return interrupted.rowCount;
});

export const claimSyncItem = async (db: Pool) => withTransaction(db, async (client) => {
  const selected = await client.query<SyncWorkItem>(`SELECT i.id, i.run_id, i.codigo, i.company_ids, r.requested_by, r.requested_by_name
    FROM public.erp_sync_run_items i JOIN public.erp_sync_runs r ON r.id = i.run_id
    WHERE r.status = 'running' AND i.status = 'pending' ORDER BY r.started_at, i.codigo LIMIT 1 FOR UPDATE OF i SKIP LOCKED`);
  const item = selected.rows[0];
  if (!item) return null;
  await client.query(`UPDATE public.erp_sync_run_items SET status = 'processing', started_at = now() WHERE id = $1::uuid`, [item.id]);
  await client.query(`UPDATE public.erp_sync_runs SET last_progress_at = now() WHERE id = $1::uuid`, [item.run_id]);
  return item;
});

export const failSyncItem = async (db: Pool, item: SyncWorkItem, message: string) => withTransaction(db, async (client) => {
  const result = await client.query(`UPDATE public.erp_sync_run_items SET status = 'failed', error_message = $2, finished_at = now() WHERE id = $1::uuid AND status = 'processing' RETURNING id`, [item.id, message]);
  if (result.rowCount !== 1) throw new Error(`Cannot fail Sync item ${item.id}: it is no longer processing`);
  await writeSyncLog(client, item.requested_by, "code", "error", { run_id: item.run_id, codigo: item.codigo, error: message });
  await finishRun(client, item.run_id);
});

export const applySyncItem = async (db: Pool, item: SyncWorkItem, payload: unknown) => {
  const prepared = item.company_ids.length ? prepareErpCompany(payload, item.codigo) : null;
  return withTransaction(db, async (client) => {
    const claim = await client.query(`SELECT id FROM public.erp_sync_run_items WHERE id = $1::uuid AND status = 'processing' FOR UPDATE`, [item.id]);
    if (claim.rowCount !== 1) throw new Error(`Sync item ${item.id} is no longer processing`);
    // Legacy units may have empty Obs and distinct names as their only local
    // identity. Read the entire current group to recognize shared codes, but
    // only update IDs captured at the start of this run.
    const linked = await client.query<Record<string, unknown>>(`SELECT * FROM public.empresas WHERE btrim(codigo) = $1 AND deleted_at IS NULL ORDER BY id FOR UPDATE`, [item.codigo]);
    const selectedIds = new Set(item.company_ids);
    const rows = linked.rows.filter((row) => selectedIds.has(String(row.id)));
    const sharedCode = item.company_ids.length > 1 || linked.rows.length > 1;
    const details: SyncItemDetails = { companies: [], history: [], history_changes: [], warnings: prepared ? [...prepared.warnings] : [] };
    let updated = 0;
    let status: string = !rows.length ? "local_not_found" : !prepared ? "erp_not_found" : "no_changes";
    if (rows.length && prepared) {
      if (rows.length !== item.company_ids.length) details.warnings.push("Alguns cadastros foram excluídos ou tiveram o código alterado após o início; esses cadastros foram preservados.");
      if (sharedCode) details.warnings.push("Código compartilhado: nomes e endereços próprios das unidades foram preservados.");
      for (const row of rows) {
        const branch = typeof row.obs === "string" && Boolean(row.obs.trim());
        const preserveUnit = sharedCode || branch;
        if (branch && !sharedCode) details.warnings.push("Filial: nome e endereço próprios foram preservados.");
        const changes = (Object.keys(prepared.updates) as ErpSyncField[])
          .filter((field) => !preserveUnit || !(erpUnitFields as readonly string[]).includes(field))
          .map((field) => ({ field, before: normalizeErpSyncValue(field, row[field]), after: prepared.updates[field]! }))
          .filter((change) => change.before !== change.after);
        details.companies.push({ id: String(row.id), name: typeof row.empresa === "string" ? row.empresa : null, is_branch: branch, changes });
        if (!changes.length) continue;
        const assignments = changes.map((change, index) => `"${change.field}" = $${index + 1}`).join(", ");
        const result = await client.query<{ data: unknown }>(`UPDATE public.empresas SET ${assignments}, updated_at = now() WHERE id = $${changes.length + 1}::uuid RETURNING to_jsonb(empresas) AS data`, [...changes.map((change) => change.after), row.id]);
        await client.query(`INSERT INTO public.audit_logs (table_name, action, record_id, user_id, user_name, old_data, new_data) VALUES ('empresas', 'UPDATE', $1, $2::uuid, $3, $4::jsonb, $5::jsonb)`, [row.id, item.requested_by, item.requested_by_name, JSON.stringify(row), JSON.stringify(result.rows[0].data)]);
        updated++;
      }
      const history = await client.query<{ record: OdontoartReajuste }>(`SELECT record FROM public.erp_company_adjustments WHERE codigo = $1 FOR UPDATE`, [item.codigo]);
      const records = new Map(history.rows.map(({ record }) => [`${record.planoCodigo}:${record.id}`, record]));
      for (const received of prepared.history) {
        const key = `${received.planoCodigo}:${received.id}`;
        const previous = records.get(key);
        if (isDeepStrictEqual(previous, received)) continue;
        await client.query(`INSERT INTO public.erp_company_adjustments (codigo, plano_codigo, id_reajuste, record)
          VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (codigo, plano_codigo, id_reajuste)
          DO UPDATE SET record = EXCLUDED.record, updated_at = now()`, [item.codigo, received.planoCodigo, received.id, JSON.stringify(received)]);
        details.history_changes.push({ before: previous ?? null, after: received });
        records.set(key, received);
      }
      details.history = [...records.values()].sort((a, b) => b.data.localeCompare(a.data) || b.id - a.id);
      if (updated || details.history_changes.length) status = "updated";
    }
    const error = status === "erp_not_found" ? "ERP não retornou a empresa para este código." : status === "local_not_found" ? "Nenhum cadastro ativo com esse código permanece na seleção." : null;
    await client.query(`UPDATE public.erp_sync_run_items SET status = $2, updated_companies = $3, changed_adjustments = $4, details = $5::jsonb, error_message = $6, warning_count = $7, finished_at = now() WHERE id = $1::uuid`, [item.id, status, updated, details.history_changes.length, prepared && rows.length ? JSON.stringify(details) : null, error, prepared && rows.length ? details.warnings.length : 0]);
    await writeSyncLog(client, item.requested_by, "code", error ? "error" : "success", { run_id: item.run_id, codigo: item.codigo, status, updated_companies: updated, changed_adjustments: details.history_changes.length });
    await finishRun(client, item.run_id);
    return status;
  });
};
