CREATE TABLE aceite_digital (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    vendor_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    vendor_name text,
    entry_date date NOT NULL DEFAULT CURRENT_DATE,
    vidas integer NOT NULL CHECK (vidas >= 0),
    created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    CONSTRAINT aceite_digital_vendor_entry_date_unique UNIQUE (vendor_user_id, entry_date)
);

CREATE INDEX aceite_digital_entry_date_idx ON aceite_digital (entry_date);

CREATE TABLE audit_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    table_name text NOT NULL,
    action text NOT NULL,
    record_id text,
    user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
    user_name text,
    old_data jsonb,
    new_data jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX audit_logs_created_idx ON audit_logs (created_at DESC);
CREATE INDEX audit_logs_table_idx ON audit_logs (table_name);
CREATE INDEX audit_logs_user_idx ON audit_logs (user_id);

CREATE OR REPLACE FUNCTION prune_audit_logs_14d()
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
    deleted_count bigint;
BEGIN
    DELETE FROM audit_logs
    WHERE created_at < now() - interval '14 days';

    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION prune_audit_logs_14d() FROM PUBLIC;

CREATE TABLE visit_supervisors (
    visit_id uuid NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
    supervisor_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (visit_id, supervisor_user_id)
);

CREATE INDEX visit_supervisors_user_idx ON visit_supervisors (supervisor_user_id);

CREATE TABLE visit_supervisor_register (
    visit_id uuid PRIMARY KEY REFERENCES visits(id) ON DELETE CASCADE,
    quantidade_vidas integer CHECK (quantidade_vidas >= 0),
    quantidade_funcionarios integer NOT NULL CHECK (quantidade_funcionarios >= 0),
    descricao_visita text NOT NULL CHECK (
        descricao_visita IN (
            'REUNIAO_REALIZADA',
            'VISITA_MARCADA',
            'VISITA_PENDENTE',
            'VISITA_NAO_AUTORIZADA',
            'DUVIDAS_SOBRE_PORTAL_PLANO',
            'LISTA_SOLICITADA',
            'LISTA_RECEBIDA',
            'ODONTOMOVEL_ALINHADO',
            'ACAO_SIPAT_REALIZADA',
            'RETENCAO_REALIZADA',
            'RETENCAO_SEM_SUCESSO',
            'CANCELAMENTO_SOLICITADO'
        )
    ),
    pessoa_contato_mesma boolean NOT NULL,
    pessoa text,
    contato text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by_user_id uuid REFERENCES app_users(id) ON DELETE SET NULL
);

CREATE INDEX visit_supervisor_register_updated_idx ON visit_supervisor_register (updated_at DESC);

CREATE TABLE queue_release_settings (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    feature_start_at timestamptz NOT NULL DEFAULT now(),
    default_waiting_days integer NOT NULL DEFAULT 30 CHECK (default_waiting_days > 0),
    reminder_days integer[] NOT NULL DEFAULT ARRAY[30, 15, 7, 1],
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE queue_release_controls (
    empresa_id uuid PRIMARY KEY REFERENCES empresas(id) ON DELETE CASCADE,
    codigo text,
    empresa text,
    cnpj text,
    data_contrato date NOT NULL,
    waiting_days_snapshot integer NOT NULL CHECK (waiting_days_snapshot > 0),
    eligible_at timestamptz NOT NULL,
    state text NOT NULL DEFAULT 'PENDING_WAIT'
        CHECK (state IN ('PENDING_WAIT', 'READY_AUTO', 'RELEASED_MANUAL', 'BLOCKED_MANUAL')),
    manual_block_until timestamptz,
    manual_reason text,
    manual_override_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
    manual_override_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX queue_release_controls_state_idx ON queue_release_controls (state);
CREATE INDEX queue_release_controls_eligible_idx ON queue_release_controls (eligible_at);
CREATE INDEX queue_release_controls_empresa_state_idx
    ON queue_release_controls (empresa_id, state, eligible_at, manual_block_until);

CREATE TABLE queue_release_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    empresa_id uuid NOT NULL REFERENCES queue_release_controls(empresa_id) ON DELETE CASCADE,
    event_type text NOT NULL CHECK (
        event_type IN (
            'NEW_COMPANY_WAITING', 'COUNTDOWN_30', 'COUNTDOWN_15', 'COUNTDOWN_7', 'COUNTDOWN_1',
            'RULE_CHANGED', 'RELEASED_MANUAL', 'BLOCKED_MANUAL'
        )
    ),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX queue_release_events_created_idx ON queue_release_events (created_at DESC);
CREATE INDEX queue_release_events_empresa_created_idx ON queue_release_events (empresa_id, created_at DESC);
CREATE UNIQUE INDEX queue_release_events_single_alert_idx
    ON queue_release_events (empresa_id, event_type)
    WHERE event_type IN ('NEW_COMPANY_WAITING', 'COUNTDOWN_30', 'COUNTDOWN_15', 'COUNTDOWN_7', 'COUNTDOWN_1');

CREATE TABLE queue_release_event_receipts (
    event_id uuid NOT NULL REFERENCES queue_release_events(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    acknowledged_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (event_id, user_id)
);

CREATE INDEX queue_release_event_receipts_user_idx
    ON queue_release_event_receipts (user_id, acknowledged_at DESC);

CREATE TABLE vendor_next_route_releases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    vendor_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    release_date date NOT NULL,
    released_by_user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (vendor_user_id, release_date)
);

CREATE INDEX vendor_next_route_releases_vendor_date_idx
    ON vendor_next_route_releases (vendor_user_id, release_date);

CREATE TABLE route_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_date date NOT NULL,
    event_type text NOT NULL CHECK (event_type IN ('TREINAMENTO', 'REUNIAO')),
    event_time time,
    notes text,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX route_events_date_idx ON route_events (event_date);
CREATE INDEX route_events_created_idx ON route_events (created_at DESC);

CREATE TABLE route_actions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    start_date date NOT NULL,
    end_date date NOT NULL,
    notes text NOT NULL CHECK (length(btrim(notes)) > 0),
    active boolean NOT NULL DEFAULT true,
    created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (end_date >= start_date)
);

CREATE INDEX route_actions_active_period_idx
    ON route_actions (start_date, end_date)
    WHERE active = true;

CREATE TABLE route_action_completions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    action_id uuid NOT NULL REFERENCES route_actions(id) ON DELETE CASCADE,
    route_date date NOT NULL,
    vendor_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    vendor_name text,
    company_name text,
    completed boolean NOT NULL DEFAULT true,
    reason text,
    completed_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (action_id, route_date, vendor_user_id),
    CHECK (completed OR length(btrim(coalesce(reason, ''))) > 0)
);

CREATE INDEX route_action_completions_vendor_date_idx
    ON route_action_completions (vendor_user_id, route_date);
CREATE INDEX route_action_completions_action_date_idx
    ON route_action_completions (action_id, route_date);

CREATE TABLE system_news (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    titulo text NOT NULL CHECK (char_length(btrim(titulo)) > 0),
    descricao text NOT NULL CHECK (char_length(btrim(descricao)) > 0),
    tipo text NOT NULL CHECK (tipo IN ('MELHORIA', 'ATUALIZACAO', 'CORRECAO', 'MANUTENCAO', 'AVISO')),
    modulo text NOT NULL CHECK (char_length(btrim(modulo)) > 0),
    roles_permitidos text[] NOT NULL CHECK (cardinality(roles_permitidos) > 0),
    data_publicacao timestamptz NOT NULL DEFAULT now(),
    ativo boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
    updated_by uuid REFERENCES app_users(id) ON DELETE SET NULL
);

CREATE INDEX system_news_publication_idx ON system_news (data_publicacao DESC, created_at DESC);
CREATE INDEX system_news_module_idx ON system_news (modulo);
CREATE INDEX system_news_active_idx ON system_news (ativo);
CREATE INDEX system_news_roles_idx ON system_news USING gin (roles_permitidos);

CREATE TABLE system_news_reads (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    update_id uuid NOT NULL REFERENCES system_news(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    read_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (update_id, user_id)
);

CREATE INDEX system_news_reads_user_idx ON system_news_reads (user_id);
CREATE INDEX system_news_reads_update_idx ON system_news_reads (update_id);
CREATE INDEX system_news_reads_user_read_idx ON system_news_reads (user_id, read_at DESC);

CREATE TABLE system_news_admin_secrets (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    password_hash text NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE system_news_admin_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX system_news_admin_sessions_user_idx ON system_news_admin_sessions (user_id, expires_at DESC);
CREATE INDEX system_news_admin_sessions_active_idx
    ON system_news_admin_sessions (expires_at DESC)
    WHERE revoked_at IS NULL;

CREATE TABLE erp_sync_release_secret (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    password_hash text NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE erp_sync_manual_logs (
    id bigserial PRIMARY KEY,
    user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
    action text NOT NULL,
    status text NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX erp_sync_manual_logs_created_idx ON erp_sync_manual_logs (created_at DESC);
CREATE INDEX erp_sync_manual_logs_user_created_idx ON erp_sync_manual_logs (user_id, created_at DESC);
