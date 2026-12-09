-- Preserve the exact interval represented by each monthly replacement.
ALTER TABLE public.kpi_movimentos_mensais
    ADD COLUMN period_start_date date,
    ADD COLUMN period_end_date date;

UPDATE public.kpi_movimentos_mensais AS movement
SET period_start_date = greatest(movement.competencia, run.period_start_date),
    period_end_date = least((movement.competencia + interval '1 month - 1 day')::date, run.period_end_date)
FROM public.kpi_sync_runs AS run
WHERE run.id = movement.sync_run_id
  AND movement.competencia <= run.period_end_date
  AND (movement.competencia + interval '1 month')::date > run.period_start_date;

ALTER TABLE public.kpi_movimentos_mensais
    ADD CONSTRAINT kpi_monthly_period_check CHECK (
        (period_start_date IS NULL AND period_end_date IS NULL)
        OR (period_start_date IS NOT NULL AND period_end_date IS NOT NULL
            AND period_start_date >= competencia
            AND period_end_date >= period_start_date
            AND period_end_date < (competencia + interval '1 month')::date)
    );

CREATE INDEX kpi_completed_readings_date_idx
    ON public.kpi_sync_run_items (finished_at, run_id)
    WHERE status = 'completed';
