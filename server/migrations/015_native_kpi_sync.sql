CREATE TABLE public.kpi_sync_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source text NOT NULL CHECK (source IN ('api_daily', 'manual_upload', 'manual_sync')),
    status text NOT NULL CHECK (status IN ('running', 'success', 'failed')),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    requested_by_user_id uuid REFERENCES public.app_users(id) ON DELETE SET NULL,
    total_codes integer NOT NULL DEFAULT 0 CHECK (total_codes >= 0),
    processed_codes integer NOT NULL DEFAULT 0 CHECK (processed_codes >= 0),
    remaining_codes integer NOT NULL DEFAULT 0 CHECK (remaining_codes >= 0),
    changed_codes integer NOT NULL DEFAULT 0 CHECK (changed_codes >= 0),
    failed_codes integer NOT NULL DEFAULT 0 CHECK (failed_codes >= 0),
    error_message text,
    last_progress_at timestamptz NOT NULL DEFAULT now(),
    current_code text,
    current_stage text,
    current_code_started_at timestamptz,
    current_attempt integer CHECK (current_attempt IS NULL OR current_attempt > 0),
    period_start_date date NOT NULL,
    period_end_date date NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT kpi_sync_runs_period_dates_check CHECK (period_start_date <= period_end_date)
);

CREATE INDEX kpi_sync_runs_started_at_idx ON public.kpi_sync_runs (started_at DESC);
CREATE UNIQUE INDEX kpi_sync_runs_single_active_idx ON public.kpi_sync_runs (status) WHERE status = 'running';

CREATE TABLE public.kpi_sync_run_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL REFERENCES public.kpi_sync_runs(id) ON DELETE CASCADE,
    codigo text NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'retrying', 'completed', 'failed', 'stopped')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    worker_id text,
    claimed_at timestamptz,
    heartbeat_at timestamptz,
    started_at timestamptz,
    finished_at timestamptz,
    next_retry_at timestamptz,
    last_error text,
    error_code text,
    previous_value jsonb,
    received_value jsonb,
    changed boolean NOT NULL DEFAULT false,
    kpi_status text,
    kpi_error text,
    duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT kpi_sync_run_items_run_codigo_key UNIQUE (run_id, codigo)
);

CREATE INDEX kpi_sync_run_items_run_status_idx ON public.kpi_sync_run_items (run_id, status, created_at, id);
CREATE INDEX kpi_sync_run_items_stale_claim_idx ON public.kpi_sync_run_items (heartbeat_at, claimed_at) WHERE status = 'processing';

CREATE TABLE public.kpi_sync_run_errors (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sync_run_id uuid NOT NULL REFERENCES public.kpi_sync_runs(id) ON DELETE CASCADE,
    codigo text NOT NULL,
    stage text NOT NULL,
    error_message text NOT NULL,
    http_status integer,
    payload_preview text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX kpi_sync_run_errors_run_idx ON public.kpi_sync_run_errors (sync_run_id, created_at DESC);
CREATE INDEX kpi_sync_run_errors_code_idx ON public.kpi_sync_run_errors (codigo);

CREATE TABLE public.kpi_movimentos_mensais (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    codigo text NOT NULL,
    empresa text,
    competencia date NOT NULL CHECK (extract(day FROM competencia) = 1),
    entradas integer NOT NULL CHECK (entradas >= 0),
    saidas integer NOT NULL CHECK (saidas >= 0),
    saldo integer GENERATED ALWAYS AS (entradas - saidas) STORED,
    categoria text NOT NULL CHECK (categoria IN ('So perda', 'Queda', 'Crescimento', 'So ganho', 'Neutro')),
    sync_run_id uuid REFERENCES public.kpi_sync_runs(id) ON DELETE SET NULL,
    consultado_em timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT kpi_movimentos_mensais_codigo_competencia_key UNIQUE (codigo, competencia)
);

CREATE INDEX kpi_movimentos_mensais_competencia_codigo_idx ON public.kpi_movimentos_mensais (competencia, codigo);
CREATE INDEX kpi_movimentos_mensais_run_competencia_codigo_idx ON public.kpi_movimentos_mensais (sync_run_id, competencia, codigo);
