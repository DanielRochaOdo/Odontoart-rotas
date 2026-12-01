CREATE TYPE user_role AS ENUM ('VENDEDOR', 'SUPERVISOR', 'ASSISTENTE');

CREATE TABLE app_users (
    id uuid PRIMARY KEY,
    email text NOT NULL,
    password_hash text NOT NULL,
    email_confirmed_at timestamptz,
    last_sign_in_at timestamptz,
    created_at timestamptz NOT NULL,
    CONSTRAINT app_users_email_nonempty CHECK (length(btrim(email)) > 0)
);

CREATE UNIQUE INDEX app_users_email_lower_unique_idx ON app_users (lower(email));

CREATE TABLE app_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    token_hash char(64) NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CONSTRAINT app_sessions_expiration_after_creation CHECK (expires_at > created_at)
);

CREATE INDEX app_sessions_user_expiration_idx ON app_sessions (user_id, expires_at DESC);

CREATE TABLE auth_login_attempts (
    email_hash char(64) PRIMARY KEY,
    window_started_at timestamptz NOT NULL,
    failed_attempts smallint NOT NULL,
    CONSTRAINT auth_login_attempts_failed_nonnegative CHECK (failed_attempts >= 0)
);

CREATE TABLE profiles (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL UNIQUE REFERENCES app_users(id) ON DELETE CASCADE,
    role user_role NOT NULL,
    display_name text,
    created_at timestamptz DEFAULT now(),
    supervisor_id uuid REFERENCES profiles(id) ON DELETE SET NULL,
    vendedor_id uuid REFERENCES profiles(id) ON DELETE SET NULL,
    nome text,
    can_access_next_route_dashboard boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    is_inactive boolean NOT NULL DEFAULT false,
    CONSTRAINT profiles_supervisor_no_parent CHECK (
        role <> 'SUPERVISOR' OR (supervisor_id IS NULL AND vendedor_id IS NULL)
    ),
    CONSTRAINT profiles_assistente_no_parent CHECK (
        role <> 'ASSISTENTE' OR (supervisor_id IS NULL AND vendedor_id IS NULL)
    ),
    CONSTRAINT profiles_vendor_requires_supervisor CHECK (
        role <> 'VENDEDOR' OR (supervisor_id IS NOT NULL AND vendedor_id IS NULL)
    )
);

CREATE TABLE empresas (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    empresa text,
    nome_fantasia text,
    perfil_visita text,
    endereco text,
    bairro text,
    cidade text,
    uf text,
    created_at timestamptz DEFAULT now(),
    codigo text,
    situacao text DEFAULT 'Ativo',
    cep text,
    valor numeric,
    complemento text,
    corte numeric,
    venc numeric,
    data_da_ultima_visita timestamptz,
    pessoa text,
    contato text,
    grupo text,
    obs_comercial text,
    obs text,
    cnpj text,
    latitude double precision,
    longitude double precision,
    geocode_source text,
    geocode_updated_at timestamptz,
    instructions text,
    visit_completed_vidas integer,
    visit_generated_at timestamptz,
    vendedor text,
    supervisor text,
    categoria text,
    dedupe_key text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    reajuste_pct numeric,
    competencia text,
    regra_visita_observacao text,
    vidas_qtde numeric,
    CONSTRAINT empresas_regra_visita_observacao_len_chk CHECK (
        regra_visita_observacao IS NULL OR length(btrim(regra_visita_observacao)) <= 50
    )
);

CREATE UNIQUE INDEX empresas_dedupe_key_unique_idx ON empresas (dedupe_key)
    WHERE dedupe_key IS NOT NULL;

CREATE TABLE routes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    assigned_to_user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
    date date,
    created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
    created_at timestamptz DEFAULT now()
);

CREATE TABLE route_stops (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    route_id uuid REFERENCES routes(id) ON DELETE CASCADE,
    stop_order integer,
    notes text,
    empresa_id uuid REFERENCES empresas(id) ON DELETE SET NULL
);

CREATE TABLE visits (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    assigned_to_user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
    assigned_to_name text,
    visit_date date NOT NULL,
    perfil_visita text,
    route_id uuid REFERENCES routes(id) ON DELETE SET NULL,
    completed_at timestamptz,
    completed_vidas integer,
    created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
    created_at timestamptz DEFAULT now(),
    no_visit_reason text,
    perfil_visita_opcoes text,
    instructions text,
    empresa_id uuid REFERENCES empresas(id) ON DELETE RESTRICT,
    visit_type text NOT NULL DEFAULT 'VENDEDOR'
        CHECK (visit_type IN ('VENDEDOR', 'SUPERVISOR_RELACIONAMENTO')),
    supervisor_reason text
        CHECK (supervisor_reason IS NULL OR supervisor_reason IN ('RETENCAO', 'RELACIONAMENTO', 'EMPRESA_INADIMPLENTE', 'EVENTO_ODONTOMOVEL')),
    register_mode text NOT NULL DEFAULT 'PADRAO'
        CHECK (register_mode IN ('PADRAO', 'SUPERVISOR_DIFERENCIADO')),
    visit_time time,
    registered_by_user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    no_visit_observation text
);

CREATE INDEX routes_assignee_date_id_idx ON routes (assigned_to_user_id, date, id);
CREATE INDEX route_stops_route_order_idx ON route_stops (route_id, stop_order, id);
CREATE INDEX visits_assignee_date_idx ON visits (assigned_to_user_id, visit_date);
CREATE INDEX visits_route_empresa_idx ON visits (route_id, empresa_id);
CREATE INDEX visits_empresa_date_idx ON visits (empresa_id, visit_date DESC);
