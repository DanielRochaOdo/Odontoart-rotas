CREATE TABLE public.erp_sync_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    mode text NOT NULL CHECK (mode IN ('all', 'selected', 'retry')),
    source_run_id uuid REFERENCES public.erp_sync_runs(id),
    requested_by uuid REFERENCES public.app_users(id) ON DELETE SET NULL,
    requested_by_name text NOT NULL,
    status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'completed_with_errors')),
    total_codes integer NOT NULL DEFAULT 0 CHECK (total_codes >= 0),
    total_companies integer NOT NULL DEFAULT 0 CHECK (total_companies >= 0),
    companies_without_code integer NOT NULL CHECK (companies_without_code >= 0),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    last_progress_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX erp_sync_runs_single_active_idx ON public.erp_sync_runs (status) WHERE status = 'running';
CREATE INDEX erp_sync_runs_started_at_idx ON public.erp_sync_runs (started_at DESC, id);

CREATE TABLE public.erp_sync_run_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL REFERENCES public.erp_sync_runs(id) ON DELETE CASCADE,
    codigo text NOT NULL CHECK (length(btrim(codigo)) > 0),
    company_ids uuid[] NOT NULL,
    company_name text,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'updated', 'no_changes', 'failed', 'erp_not_found', 'local_not_found')),
    started_at timestamptz,
    finished_at timestamptz,
    updated_companies integer NOT NULL DEFAULT 0 CHECK (updated_companies >= 0),
    changed_adjustments integer NOT NULL DEFAULT 0 CHECK (changed_adjustments >= 0),
    warning_count integer NOT NULL DEFAULT 0 CHECK (warning_count >= 0),
    error_message text,
    details jsonb,
    UNIQUE (run_id, codigo)
);

CREATE INDEX erp_sync_run_items_status_idx ON public.erp_sync_run_items (run_id, status, codigo);

-- Shared by company code: a branch never needs a duplicate history copy.
-- Missing ERP records are retained; synchronization only inserts or changes
-- explicitly returned records. Historical run details keep before/after values.
CREATE TABLE public.erp_company_adjustments (
    codigo text NOT NULL,
    plano_codigo integer NOT NULL CHECK (plano_codigo IN (2, 18, 19, 20)),
    id_reajuste bigint NOT NULL CHECK (id_reajuste > 0),
    record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (codigo, plano_codigo, id_reajuste)
);

-- Release tokens no longer authorize any Sync operation.
UPDATE public.erp_sync_unlock_sessions SET revoked_at = now() WHERE revoked_at IS NULL;
