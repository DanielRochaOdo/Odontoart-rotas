import { createDatabasePool } from "./database.js";
import { config } from "./config.js";
import { loadMigrationManifest } from "./migrationManifest.js";

const advisoryLockKey = 742_190_311;

const database = createDatabasePool();
const client = await database.connect();

try {
  if (config.DB_USER === config.DB_RUNTIME_ROLE) {
    throw new Error("Migration connection and runtime database roles must be distinct");
  }

  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock($1)", [advisoryLockKey]);
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  for (const { name, checksum, sql } of await loadMigrationManifest()) {
    const existing = await client.query<{ checksum: string }>(
      "SELECT checksum FROM schema_migrations WHERE name = $1",
      [name],
    );

    if (existing.rowCount === 1) {
      if (existing.rows[0].checksum !== checksum) {
        throw new Error(`Applied migration ${name} has changed; create a new migration instead`);
      }
      continue;
    }

    await client.query(sql);
    await client.query(
      "INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)",
      [name, checksum],
    );
    process.stdout.write(`Applied ${name}\n`);
  }

  await client.query("SELECT set_config('app.runtime_role', $1, true)", [config.DB_RUNTIME_ROLE]);
  await client.query(`
    DO $grant_runtime_access$
    DECLARE runtime_role text := current_setting('app.runtime_role');
    BEGIN
      EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', runtime_role);
      EXECUTE format('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM %I', runtime_role);
      EXECUTE format('REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM %I', runtime_role);
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
        current_user,
        runtime_role
      );
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I',
        current_user,
        runtime_role
      );
      EXECUTE format('GRANT SELECT ON TABLE public.app_users, public.profiles, public.empresas, public.visits, public.routes, public.route_stops, public.visit_supervisors, public.queue_release_settings, public.queue_release_controls, public.aceite_digital, public.visit_change_state TO %I', runtime_role);
      EXECUTE format('GRANT UPDATE (default_waiting_days, reminder_days, updated_at) ON TABLE public.queue_release_settings TO %I', runtime_role);
      EXECUTE format('GRANT INSERT, UPDATE, DELETE ON TABLE public.queue_release_controls TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.queue_release_events, public.queue_release_event_receipts TO %I', runtime_role);
      EXECUTE format('GRANT SELECT ON TABLE public.system_news, public.system_news_reads, public.system_news_admin_secrets, public.system_news_admin_sessions TO %I', runtime_role);
      -- Row-locking SELECT statements require UPDATE on at least one column; these endpoints only read the secrets.
      EXECUTE format('GRANT UPDATE (updated_at) ON TABLE public.system_news_admin_secrets, public.erp_sync_release_secret TO %I', runtime_role);
      EXECUTE format('GRANT SELECT ON TABLE public.schema_migrations TO %I', runtime_role);
      EXECUTE format('GRANT SELECT ON TABLE public.audit_logs TO %I', runtime_role);
      EXECUTE format('GRANT SELECT ON TABLE public.kpi_imports, public.kpi_import_rows TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.kpi_sync_runs, public.kpi_sync_run_items, public.kpi_sync_run_errors, public.kpi_movimentos_mensais TO %I', runtime_role);
      EXECUTE format('GRANT SELECT ON TABLE public.erp_sync_release_secret TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.erp_sync_unlock_sessions TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.erp_sync_runs, public.erp_sync_run_items, public.erp_company_adjustments TO %I', runtime_role);
      EXECUTE format('GRANT INSERT ON TABLE public.erp_sync_manual_logs TO %I', runtime_role);
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE public.erp_sync_manual_logs_id_seq TO %I', runtime_role);
      EXECUTE format('GRANT INSERT (id, email, password_hash, email_confirmed_at, created_at), UPDATE (email, email_confirmed_at, password_hash) ON TABLE public.app_users TO %I', runtime_role);
      EXECUTE format('GRANT INSERT (user_id, role, display_name, nome, can_access_next_route_dashboard, supervisor_id, vendedor_id, is_inactive), UPDATE (display_name, nome, supervisor_id, vendedor_id, can_access_next_route_dashboard, updated_at) ON TABLE public.profiles TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.app_sessions, public.auth_login_attempts TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.routes, public.route_stops TO %I', runtime_role);
      EXECUTE format('GRANT UPDATE (assigned_to_user_id, assigned_to_name, visit_date, route_id, updated_at, completed_at, completed_vidas, perfil_visita, perfil_visita_opcoes, instructions, visit_time, register_mode, registered_by_user_id, no_visit_reason, no_visit_observation, visit_type, supervisor_reason, created_by) ON TABLE public.visits TO %I', runtime_role);
      EXECUTE format('GRANT INSERT ON TABLE public.visits TO %I', runtime_role);
      EXECUTE format('GRANT INSERT (codigo, corte, venc, valor, reajuste_pct, competencia, vidas_qtde, data_da_ultima_visita, cep, cnpj, empresa, pessoa, contato, grupo, obs_comercial, obs, regra_visita_observacao, nome_fantasia, complemento, perfil_visita, situacao, categoria, endereco, bairro, cidade, uf, dedupe_key) ON TABLE public.empresas TO %I', runtime_role);
      EXECUTE format('GRANT INSERT (empresa_id, codigo, empresa, cnpj, data_contrato, waiting_days_snapshot, eligible_at, state, manual_override_by, manual_override_at) ON TABLE public.queue_release_controls TO %I', runtime_role);
      EXECUTE format('GRANT INSERT (empresa_id, event_type, payload, created_by) ON TABLE public.queue_release_events TO %I', runtime_role);
      EXECUTE format('GRANT UPDATE (codigo, empresa, pessoa, contato, data_da_ultima_visita, perfil_visita, corte, venc, valor, reajuste_pct, competencia, cep, endereco, complemento, bairro, cidade, uf, supervisor, vendedor, grupo, situacao, categoria, regra_visita_observacao, obs_comercial, obs, visit_completed_vidas, visit_generated_at, cnpj, nome_fantasia, vidas_qtde, updated_at, deleted_at) ON TABLE public.empresas TO %I', runtime_role);
      EXECUTE format('GRANT DELETE ON TABLE public.visits TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, DELETE ON TABLE public.visit_supervisors TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, DELETE ON TABLE public.route_events TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, DELETE ON TABLE public.route_actions TO %I', runtime_role);
      -- Row-locking SELECT statements require UPDATE on at least one column; keep the grant column-scoped.
      EXECUTE format('GRANT UPDATE (active) ON TABLE public.route_actions TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.route_action_completions TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.vendor_next_route_releases TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.visit_supervisor_register TO %I', runtime_role);
      EXECUTE format('GRANT INSERT ON TABLE public.aceite_digital, public.audit_logs TO %I', runtime_role);
      EXECUTE format('GRANT INSERT, UPDATE, DELETE ON TABLE public.system_news, public.system_news_reads, public.system_news_admin_sessions TO %I', runtime_role);
    END;
    $grant_runtime_access$
  `);

  const rowLockColumns = [
    ["public.route_actions", "active"],
    ["public.system_news_admin_secrets", "updated_at"],
    ["public.erp_sync_release_secret", "updated_at"],
  ] as const;
  for (const [tableName, columnName] of rowLockColumns) {
    const privilege = await client.query<{ allowed: boolean }>(
      `SELECT has_table_privilege($1, $2, 'SELECT')
              AND has_column_privilege($1, $2, $3, 'UPDATE') AS allowed`,
      [config.DB_RUNTIME_ROLE, tableName, columnName],
    );
    if (privilege.rows[0]?.allowed !== true) {
      throw new Error(`Runtime role lacks row-lock privileges on ${tableName}.${columnName}`);
    }
  }

  await client.query("COMMIT");
} catch (error) {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackError) {
    throw new AggregateError([error, rollbackError], "Migration failed and its database transaction could not be rolled back");
  }
  throw error;
} finally {
  client.release();
  await database.end();
}
