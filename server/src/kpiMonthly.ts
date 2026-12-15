import type { Pool, PoolClient } from "pg";
import type { KpiMovement } from "./kpiDomain.js";

// The caller owns the transaction and the run/item locks.
export const persistKpiMonthlyResults = async (
  client: Pick<PoolClient, "query">,
  input: { codigo: string; runId: string; companyName: string | null; associatedTotal: number; movements: KpiMovement[] },
) => {
  const { codigo, runId, companyName, associatedTotal, movements } = input;
  if (movements.length === 0) throw new Error(`No monthly KPI results for ${codigo}`);
  for (const movement of movements) {
    await client.query(
      `INSERT INTO public.kpi_movimentos_mensais
        (codigo, empresa, competencia, entradas, saidas, categoria, sync_run_id, period_start_date, period_end_date, consultado_em, updated_at)
       VALUES ($1, $2, $3::date, $4, $5, $6, $7::uuid, $8::date, $9::date, now(), now())
       ON CONFLICT (codigo, competencia) DO UPDATE
       SET empresa = EXCLUDED.empresa, entradas = EXCLUDED.entradas, saidas = EXCLUDED.saidas,
           categoria = EXCLUDED.categoria, sync_run_id = EXCLUDED.sync_run_id,
           period_start_date = EXCLUDED.period_start_date, period_end_date = EXCLUDED.period_end_date,
           consultado_em = EXCLUDED.consultado_em, updated_at = now()`,
      [codigo, companyName, movement.competence, movement.entries, movement.exits, movement.category, runId, movement.from, movement.to],
    );
  }
  // An older month only replaces its own history. The current category always
  // comes from the newest stored month, including after a multi-month run.
  const result = await client.query(
    `UPDATE public.empresas AS empresa
     SET vidas_qtde = $2::numeric, categoria = latest.categoria, updated_at = now()
     FROM (SELECT categoria FROM public.kpi_movimentos_mensais WHERE codigo = $1 ORDER BY competencia DESC LIMIT 1) AS latest
     WHERE regexp_replace(btrim(empresa.codigo::text), '\\.[0-9]+$', '') = $1
       AND (empresa.vidas_qtde IS DISTINCT FROM $2::numeric OR empresa.categoria IS DISTINCT FROM latest.categoria)`,
    [codigo, associatedTotal],
  );
  return result.rowCount;
};

export const readKpiMonthlyDashboard = async (database: Pick<Pool, "query">, competence: string) => {
  // One statement provides a consistent database snapshot for cards and charts.
  const result = await database.query(
    `WITH months AS (
       SELECT month::date AS competencia
       FROM generate_series($1::date - interval '11 months', $1::date, interval '1 month') AS month
     ), life_runs AS (
       SELECT date_trunc('month', item.finished_at AT TIME ZONE 'America/Fortaleza')::date AS competencia,
              run.id, run.started_at, max(item.finished_at) AS vidas_lidas_em,
              sum(CASE WHEN jsonb_typeof(item.received_value->'associado_total') = 'number'
                        AND item.received_value->>'associado_total' ~ '^[0-9]+$'
                       THEN (item.received_value->>'associado_total')::bigint END) AS total_vidas
       FROM public.kpi_sync_runs run
       JOIN public.kpi_sync_run_items item ON item.run_id = run.id AND item.status = 'completed'
       WHERE run.status = 'success'
         AND item.finished_at >= ($1::date - interval '11 months') AT TIME ZONE 'America/Fortaleza'
         AND item.finished_at < ($1::date + interval '1 month') AT TIME ZONE 'America/Fortaleza'
       GROUP BY competencia, run.id, run.started_at, run.total_codes
       HAVING count(DISTINCT item.codigo) = run.total_codes AND run.total_codes > 0
         AND count(*) FILTER (WHERE jsonb_typeof(item.received_value->'associado_total') = 'number'
                               AND item.received_value->>'associado_total' ~ '^[0-9]+$') = run.total_codes
     ), lives AS (
       SELECT DISTINCT ON (competencia) competencia, total_vidas, vidas_lidas_em
       FROM life_runs ORDER BY competencia, started_at DESC, id DESC
     ), monthly AS (
       SELECT months.competencia,
              count(m.codigo)::integer AS codigos,
              sum(m.entradas) AS entradas, sum(m.saidas) AS saidas,
              CASE WHEN count(m.codigo) > 0 THEN count(*) FILTER (WHERE m.categoria = 'So perda')::integer END AS so_perda,
              CASE WHEN count(m.codigo) > 0 THEN count(*) FILTER (WHERE m.categoria = 'Queda')::integer END AS queda,
              CASE WHEN count(m.codigo) > 0 THEN count(*) FILTER (WHERE m.categoria = 'Crescimento')::integer END AS crescimento,
              CASE WHEN count(m.codigo) > 0 THEN count(*) FILTER (WHERE m.categoria = 'So ganho')::integer END AS so_ganho,
              CASE WHEN count(m.codigo) > 0 THEN count(*) FILTER (WHERE m.categoria = 'Neutro')::integer END AS neutro,
              bool_or(m.period_start_date IS NULL OR m.period_end_date IS NULL
                OR m.period_start_date <> months.competencia
                OR m.period_end_date <> (months.competencia + interval '1 month - 1 day')::date
                OR (m.consultado_em AT TIME ZONE 'America/Fortaleza')::date < (months.competencia + interval '1 month - 1 day')::date
                OR run.status <> 'success') AS parcial
       FROM months
       LEFT JOIN public.kpi_movimentos_mensais m ON m.competencia = months.competencia
       LEFT JOIN public.kpi_sync_runs run ON run.id = m.sync_run_id
       GROUP BY months.competencia
     )
     SELECT
       coalesce((SELECT jsonb_agg(row ORDER BY row.codigo) FROM (
         SELECT codigo, empresa, competencia::text, entradas, saidas, saldo, categoria,
                period_start_date::text, period_end_date::text, consultado_em
         FROM public.kpi_movimentos_mensais WHERE competencia = $1::date
       ) row), '[]'::jsonb) AS rows,
       (SELECT jsonb_agg(row ORDER BY row.competencia) FROM (
         SELECT monthly.competencia::text, codigos, entradas, saidas, so_perda, queda, crescimento, so_ganho, neutro, parcial,
                lives.total_vidas, lives.vidas_lidas_em
         FROM monthly LEFT JOIN lives ON lives.competencia = monthly.competencia
       ) row) AS months`,
    [competence],
  );
  return result.rows[0];
};

export const readKpiCodeHistory = async (database: Pick<Pool, "query">, codigo: string, referenceDate: Date) => {
  const result = await database.query(
    `WITH reference AS (
       SELECT date_trunc('month', $2::timestamptz AT TIME ZONE 'America/Fortaleza')::date AS competencia
     ), months AS (
       SELECT month::date AS competencia
       FROM reference, generate_series(reference.competencia - interval '11 months', reference.competencia, interval '1 month') AS month
     )
     SELECT months.competencia::text, m.categoria, m.entradas, m.saidas, m.saldo,
            m.period_start_date::text, m.period_end_date::text, m.consultado_em,
            CASE WHEN m.codigo IS NOT NULL THEN
              m.period_start_date IS NULL OR m.period_end_date IS NULL
              OR m.period_start_date <> months.competencia
              OR m.period_end_date <> (months.competencia + interval '1 month - 1 day')::date
              OR (m.consultado_em AT TIME ZONE 'America/Fortaleza')::date < (months.competencia + interval '1 month - 1 day')::date
              OR run.id IS NULL OR run.status <> 'success'
            END AS parcial
     FROM months
     LEFT JOIN public.kpi_movimentos_mensais m ON m.competencia = months.competencia AND m.codigo = $1
     LEFT JOIN public.kpi_sync_runs run ON run.id = m.sync_run_id
     ORDER BY months.competencia`,
    [codigo, referenceDate.toISOString()],
  );
  return result.rows;
};
