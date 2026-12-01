import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, types, type PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { createDatabasePool } from "./database.js";
import { loadMigrationManifest } from "./migrationManifest.js";

const BATCH_SIZE = 300;
const IMPORT_LOCK_KEY = 742_190_312;
const SOURCE_PROJECT = "svzdcklvuhmlflmeaisk";
const sourceDatabaseUrlFile = z.string().min(1).parse(process.env.SUPABASE_SOURCE_DATABASE_URL_FILE);
const sourceDatabaseCaFile = z.string().min(1).parse(process.env.SUPABASE_SOURCE_DATABASE_CA_FILE);

const assertSourceProject = (connectionString: string) => {
  const url = new URL(connectionString);
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("Supabase source URI must use the PostgreSQL protocol");
  }

  const directHostProject = url.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/i)?.[1];
  const poolerUserProject = decodeURIComponent(url.username).match(/^postgres\.([a-z0-9]+)$/i)?.[1];
  const isSupabasePoolerHost = url.hostname.toLowerCase().endsWith(".pooler.supabase.com");
  const actualProject = directHostProject ?? (isSupabasePoolerHost ? poolerUserProject : undefined);
  if (actualProject !== SOURCE_PROJECT) {
    throw new Error(`Supabase source URI must identify project ${SOURCE_PROJECT}; no database connection was opened`);
  }
};

types.setTypeParser(1114, (value) => value);
types.setTypeParser(1184, (value) => value);

type Row = Record<string, unknown>;

type ImportSpec = {
  sourceTable: string;
  targetTable: string;
  select: string;
  count: string;
  orderBy: string;
  columns: readonly string[];
};

type ImportTableResult = {
  source: string;
  target: string;
  count: number;
  digest: string;
};

type ImportExclusionResult = {
  sourceRelation: string;
  rowCount: number;
  reason: string;
};

const specs: readonly ImportSpec[] = [
  {
    sourceTable: "auth.users",
    targetTable: "app_users",
    select: `SELECT id, email, encrypted_password AS password_hash, email_confirmed_at, last_sign_in_at, created_at FROM auth.users ORDER BY id`,
    count: "SELECT count(*)::text AS count FROM auth.users",
    orderBy: "id",
    columns: ["id", "email", "password_hash", "email_confirmed_at", "last_sign_in_at", "created_at"],
  },
  {
    sourceTable: "public.clientes",
    targetTable: "empresas",
    select: `
      SELECT id, empresa, nome_fantasia, perfil_visita, endereco, bairro, cidade, uf, created_at,
             codigo_normalizado AS codigo, situacao, cep, valor, complemento, corte, venc,
             data_da_ultima_visita, pessoa, contato, grupo, obs_comercial, obs, cnpj, latitude,
             longitude, geocode_source, geocode_updated_at, instructions, visit_completed_vidas,
             visit_generated_at, vendedor, supervisor, categoria,
             CASE
               WHEN codigo_normalizado IS DISTINCT FROM codigo THEN
                 lower(coalesce(codigo_normalizado, '')) || '|' ||
                 lower(coalesce(empresa, '')) || '|' ||
                 lower(coalesce(nome_fantasia, '')) || '|' ||
                 lower(coalesce(obs, ''))
               ELSE dedupe_key
             END AS dedupe_key,
             updated_at, deleted_at, reajuste_pct, competencia, regra_visita_observacao, vidas_qtde
      FROM (
        SELECT clientes.*,
               CASE
                 WHEN codigo IS NOT NULL AND btrim(codigo) ~ '[.][0-9]+$'
                   THEN regexp_replace(btrim(codigo), '[.][0-9]+$', '')
                 ELSE codigo
               END AS codigo_normalizado
        FROM public.clientes AS clientes
      ) AS clientes_normalizados
      ORDER BY id
    `,
    count: "SELECT count(*)::text AS count FROM public.clientes",
    orderBy: "id",
    columns: ["id", "empresa", "nome_fantasia", "perfil_visita", "endereco", "bairro", "cidade", "uf", "created_at", "codigo", "situacao", "cep", "valor", "complemento", "corte", "venc", "data_da_ultima_visita", "pessoa", "contato", "grupo", "obs_comercial", "obs", "cnpj", "latitude", "longitude", "geocode_source", "geocode_updated_at", "instructions", "visit_completed_vidas", "visit_generated_at", "vendedor", "supervisor", "categoria", "dedupe_key", "updated_at", "deleted_at", "reajuste_pct", "competencia", "regra_visita_observacao", "vidas_qtde"],
  },
  {
    sourceTable: "public.routes",
    targetTable: "routes",
    select: "SELECT id, name, assigned_to_user_id, date, created_by, created_at FROM public.routes ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.routes",
    orderBy: "id",
    columns: ["id", "name", "assigned_to_user_id", "date", "created_by", "created_at"],
  },
  {
    sourceTable: "public.route_stops",
    targetTable: "route_stops",
    select: "SELECT id, route_id, stop_order, notes, cliente_id AS empresa_id FROM public.route_stops ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.route_stops",
    orderBy: "id",
    columns: ["id", "route_id", "stop_order", "notes", "empresa_id"],
  },
  {
    sourceTable: "public.visits",
    targetTable: "visits",
    select: "SELECT id, assigned_to_user_id, assigned_to_name, visit_date, perfil_visita, route_id, completed_at, completed_vidas, created_by, created_at, no_visit_reason, perfil_visita_opcoes, instructions, cliente_id AS empresa_id, visit_type, supervisor_reason, register_mode, visit_time, registered_by_user_id, updated_at, deleted_at, no_visit_observation FROM public.visits ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.visits",
    orderBy: "id",
    columns: ["id", "assigned_to_user_id", "assigned_to_name", "visit_date", "perfil_visita", "route_id", "completed_at", "completed_vidas", "created_by", "created_at", "no_visit_reason", "perfil_visita_opcoes", "instructions", "empresa_id", "visit_type", "supervisor_reason", "register_mode", "visit_time", "registered_by_user_id", "updated_at", "deleted_at", "no_visit_observation"],
  },
  {
    sourceTable: "public.aceite_digital",
    targetTable: "aceite_digital",
    select: "SELECT id, vendor_user_id, vendor_name, entry_date, vidas, created_by, created_at, updated_at, deleted_at FROM public.aceite_digital ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.aceite_digital",
    orderBy: "id",
    columns: ["id", "vendor_user_id", "vendor_name", "entry_date", "vidas", "created_by", "created_at", "updated_at", "deleted_at"],
  },
  {
    sourceTable: "public.visit_supervisors",
    targetTable: "visit_supervisors",
    select: "SELECT visit_id, supervisor_user_id, created_by, created_at FROM public.visit_supervisors ORDER BY visit_id, supervisor_user_id",
    count: "SELECT count(*)::text AS count FROM public.visit_supervisors",
    orderBy: "visit_id, supervisor_user_id",
    columns: ["visit_id", "supervisor_user_id", "created_by", "created_at"],
  },
  {
    sourceTable: "public.visit_supervisor_register",
    targetTable: "visit_supervisor_register",
    select: "SELECT visit_id, quantidade_vidas, quantidade_funcionarios, descricao_visita, pessoa_contato_mesma, pessoa, contato, updated_at, updated_by_user_id FROM public.visit_supervisor_register ORDER BY visit_id",
    count: "SELECT count(*)::text AS count FROM public.visit_supervisor_register",
    orderBy: "visit_id",
    columns: ["visit_id", "quantidade_vidas", "quantidade_funcionarios", "descricao_visita", "pessoa_contato_mesma", "pessoa", "contato", "updated_at", "updated_by_user_id"],
  },
  {
    sourceTable: "public.queue_release_settings",
    targetTable: "queue_release_settings",
    select: "SELECT id, feature_start_at, default_waiting_days, reminder_days, created_at, updated_at FROM public.queue_release_settings ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.queue_release_settings",
    orderBy: "id",
    columns: ["id", "feature_start_at", "default_waiting_days", "reminder_days", "created_at", "updated_at"],
  },
  {
    sourceTable: "public.queue_release_controls",
    targetTable: "queue_release_controls",
    select: "SELECT empresa_id, codigo, empresa, cnpj, data_contrato, waiting_days_snapshot, eligible_at, state, manual_block_until, manual_reason, manual_override_by, manual_override_at, created_at, updated_at FROM public.queue_release_controls ORDER BY empresa_id",
    count: "SELECT count(*)::text AS count FROM public.queue_release_controls",
    orderBy: "empresa_id",
    columns: ["empresa_id", "codigo", "empresa", "cnpj", "data_contrato", "waiting_days_snapshot", "eligible_at", "state", "manual_block_until", "manual_reason", "manual_override_by", "manual_override_at", "created_at", "updated_at"],
  },
  {
    sourceTable: "public.queue_release_events",
    targetTable: "queue_release_events",
    select: "SELECT id, empresa_id, event_type, payload, created_by, created_at FROM public.queue_release_events ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.queue_release_events",
    orderBy: "id",
    columns: ["id", "empresa_id", "event_type", "payload", "created_by", "created_at"],
  },
  {
    sourceTable: "public.queue_release_event_receipts",
    targetTable: "queue_release_event_receipts",
    select: "SELECT event_id, user_id, acknowledged_at FROM public.queue_release_event_receipts ORDER BY event_id, user_id",
    count: "SELECT count(*)::text AS count FROM public.queue_release_event_receipts",
    orderBy: "event_id, user_id",
    columns: ["event_id", "user_id", "acknowledged_at"],
  },
  {
    sourceTable: "public.vendor_next_route_releases",
    targetTable: "vendor_next_route_releases",
    select: "SELECT id, vendor_user_id, release_date, released_by_user_id, created_at FROM public.vendor_next_route_releases ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.vendor_next_route_releases",
    orderBy: "id",
    columns: ["id", "vendor_user_id", "release_date", "released_by_user_id", "created_at"],
  },
  {
    sourceTable: "public.route_events",
    targetTable: "route_events",
    select: "SELECT id, event_date, event_type, event_time, notes, created_by, created_at FROM public.route_events ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.route_events",
    orderBy: "id",
    columns: ["id", "event_date", "event_type", "event_time", "notes", "created_by", "created_at"],
  },
  {
    sourceTable: "public.route_actions",
    targetTable: "route_actions",
    select: "SELECT id, start_date, end_date, notes, active, created_by, created_at FROM public.route_actions ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.route_actions",
    orderBy: "id",
    columns: ["id", "start_date", "end_date", "notes", "active", "created_by", "created_at"],
  },
  {
    sourceTable: "public.route_action_completions",
    targetTable: "route_action_completions",
    select: "SELECT id, action_id, route_date, vendor_user_id, vendor_name, company_name, completed, reason, completed_at, created_at FROM public.route_action_completions ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.route_action_completions",
    orderBy: "id",
    columns: ["id", "action_id", "route_date", "vendor_user_id", "vendor_name", "company_name", "completed", "reason", "completed_at", "created_at"],
  },
  {
    sourceTable: "public.system_news",
    targetTable: "system_news",
    select: "SELECT id, titulo, descricao, tipo, modulo, roles_permitidos, data_publicacao, ativo, created_at, updated_at, created_by, updated_by FROM public.system_news ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.system_news",
    orderBy: "id",
    columns: ["id", "titulo", "descricao", "tipo", "modulo", "roles_permitidos", "data_publicacao", "ativo", "created_at", "updated_at", "created_by", "updated_by"],
  },
  {
    sourceTable: "public.system_news_reads",
    targetTable: "system_news_reads",
    select: "SELECT id, update_id, user_id, read_at, created_at FROM public.system_news_reads ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.system_news_reads",
    orderBy: "id",
    columns: ["id", "update_id", "user_id", "read_at", "created_at"],
  },
  {
    sourceTable: "public.system_news_admin_secrets",
    targetTable: "system_news_admin_secrets",
    select: "SELECT id, password_hash, is_active, created_at, updated_at FROM public.system_news_admin_secrets ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.system_news_admin_secrets",
    orderBy: "id",
    columns: ["id", "password_hash", "is_active", "created_at", "updated_at"],
  },
  {
    sourceTable: "public.erp_sync_release_secret",
    targetTable: "erp_sync_release_secret",
    select: "SELECT id, password_hash, is_active, created_at, updated_at FROM public.erp_sync_release_secret ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.erp_sync_release_secret",
    orderBy: "id",
    columns: ["id", "password_hash", "is_active", "created_at", "updated_at"],
  },
  {
    sourceTable: "public.erp_sync_manual_logs",
    targetTable: "erp_sync_manual_logs",
    select: "SELECT id, user_id, action, status, details, created_at FROM public.erp_sync_manual_logs ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.erp_sync_manual_logs",
    orderBy: "id",
    columns: ["id", "user_id", "action", "status", "details", "created_at"],
  },
  {
    sourceTable: "public.audit_logs (last 14 days)",
    targetTable: "audit_logs",
    select: "SELECT id, table_name, action, record_id, user_id, user_name, old_data, new_data, created_at FROM public.audit_logs WHERE created_at >= now() - interval '14 days' ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.audit_logs WHERE created_at >= now() - interval '14 days'",
    orderBy: "id",
    columns: ["id", "table_name", "action", "record_id", "user_id", "user_name", "old_data", "new_data", "created_at"],
  },
  {
    sourceTable: "public.kpi_imports",
    targetTable: "kpi_imports",
    select: "SELECT id, created_by_user_id, created_by_name, source_filename, rows_in_file, valid_rows, ignored_rows, unique_codes, unvalidated_codes, status, detected_columns, found_codes, missing_codes, estimated_companies_updated, updated_rows, created_at, applied_at, applied_by_user_id FROM public.kpi_imports ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.kpi_imports",
    orderBy: "id",
    columns: ["id", "created_by_user_id", "created_by_name", "source_filename", "rows_in_file", "valid_rows", "ignored_rows", "unique_codes", "unvalidated_codes", "status", "detected_columns", "found_codes", "missing_codes", "estimated_companies_updated", "updated_rows", "created_at", "applied_at", "applied_by_user_id"],
  },
  {
    sourceTable: "public.kpi_import_rows",
    targetTable: "kpi_import_rows",
    select: "SELECT id, import_id, codigo, vidas_in, vidas_out, categoria, month_key, source_row, created_at FROM public.kpi_import_rows ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.kpi_import_rows",
    orderBy: "id",
    columns: ["id", "import_id", "codigo", "vidas_in", "vidas_out", "categoria", "month_key", "source_row", "created_at"],
  },
  {
    sourceTable: "public.kpi_import_unvalidated_codes",
    targetTable: "kpi_import_unvalidated_codes",
    select: "SELECT id, import_id, codigo, reason, created_at FROM public.kpi_import_unvalidated_codes ORDER BY id",
    count: "SELECT count(*)::text AS count FROM public.kpi_import_unvalidated_codes",
    orderBy: "id",
    columns: ["id", "import_id", "codigo", "reason", "created_at"],
  },
];

const intentionallyExcludedSourceRelations = new Map([
  ["public.pre_cadastros", "Retired module; user approved exclusion"],
  ["public.supabase_keepalive", "Supabase platform housekeeping"],
  ["public.system_news_admin_sessions", "Temporary privileged sessions must be reissued in the native system"],
  ["public.kpi_sync_snapshots", "Historical KPI synchronization state; user approved exclusion"],
  ["public.kpi_sync_runs", "Historical KPI synchronization state; user approved exclusion"],
  ["public.kpi_sync_locks", "Historical KPI synchronization state; user approved exclusion"],
  ["public.kpi_sync_run_errors", "Historical KPI synchronization state; user approved exclusion"],
  ["public.kpi_sync_run_items", "Historical KPI synchronization state; user approved exclusion"],
  ["public.kpi_movimentos_mensais", "Historical KPI movement ledger; user approved exclusion"],
  ["public.mv_cliente_latest_valid_visit", "Derived materialized cache of public.visits; native application reads visits directly and does not use this cache"],
  ["public.erp_sync_unlock_sessions", "Expired temporary ERP unlock sessions"],
  ["public.audit_logs_before_retention", "Audit rows older than the user-approved 14-day retention window"],
]);

const importedSourceRelations = new Set([
  "auth.users",
  "public.profiles",
  ...specs.map(({ sourceTable }) => sourceTable.split(" ")[0]),
]);

const expectedSourceRelations = new Set([
  ...importedSourceRelations,
  ...[...intentionallyExcludedSourceRelations.keys()].filter((relation) => relation !== "public.audit_logs_before_retention"),
]);

const normalizeName = (value: string | null) =>
  value?.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toUpperCase() ?? "";

const canonicalValue = (value: unknown): unknown => {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalValue(item)]),
    );
  }
  return value;
};

const updateDigest = (hash: ReturnType<typeof createHash>, row: Row, columns: readonly string[]) => {
  const serialized = JSON.stringify(Object.fromEntries(columns.map((column) => [column, canonicalValue(row[column])])));
  hash.update(`${Buffer.byteLength(serialized)}:`);
  hash.update(serialized);
};

const digestRows = (rows: readonly Row[], columns: readonly string[]) => {
  const hash = createHash("sha256");
  for (const row of rows) updateDigest(hash, row, columns);
  return hash.digest("hex");
};

const formatErrorChain = (error: unknown, seen = new Set<object>()): string => {
  if (!(error instanceof Error)) return String(error);
  if (seen.has(error)) return "[circular error cause]";
  seen.add(error);

  const ownStack = error.stack ?? error.message;
  if (error instanceof AggregateError) {
    const children = [...error.errors].map((child) => formatErrorChain(child, seen));
    return `${ownStack}\nAggregate causes:\n${children.join("\n")}`;
  }
  if (error.cause !== undefined) {
    return `${ownStack}\nCaused by:\n${formatErrorChain(error.cause, seen)}`;
  }
  return ownStack;
};

const missingSellerProfiles = [
  {
    email: "comercial.85991499558@odontoart.com",
    supervisorName: "PEDRO SAVIO",
  },
  {
    email: "comercial.85991635099@odontoart.com",
    supervisorName: "DIEGO BRASIL",
  },
] as const;

const insertRows = async (
  target: PoolClient,
  table: string,
  columns: readonly string[],
  rows: readonly Row[],
) => {
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const batch = rows.slice(start, start + BATCH_SIZE);
    const parameters: unknown[] = [];
    const values = batch.map((row) => {
      const placeholders = columns.map((column) => {
        parameters.push(row[column]);
        return `$${parameters.length}`;
      });
      return `(${placeholders.join(", ")})`;
    });
    await target.query(
      `INSERT INTO public.${table} (${columns.join(", ")}) VALUES ${values.join(", ")}`,
      parameters,
    );
  }
};

const fetchScalarCount = async (source: PoolClient, query: string) => {
  const result = await source.query<{ count: string }>(query);
  const count = Number(result.rows[0]?.count);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`Source count is invalid: ${result.rows[0]?.count}`);
  }
  return count;
};

const captureImportExclusions = async (source: PoolClient): Promise<ImportExclusionResult[]> => {
  const results: ImportExclusionResult[] = [];
  for (const [sourceRelation, reason] of intentionallyExcludedSourceRelations) {
    const query = sourceRelation === "public.audit_logs_before_retention"
      ? "SELECT count(*)::text AS count FROM public.audit_logs WHERE created_at < now() - interval '14 days'"
      : `SELECT count(*)::text AS count FROM ${sourceRelation}`;
    results.push({
      sourceRelation,
      rowCount: await fetchScalarCount(source, query),
      reason,
    });
  }
  return results;
};

const fetchTargetCount = async (target: PoolClient, table: string) => {
  const result = await target.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.${table}`);
  return Number(result.rows[0].count);
};

const validateTargetSchema = async (target: PoolClient) => {
  const [manifest, applied] = await Promise.all([
    loadMigrationManifest(),
    target.query<{ name: string; checksum: string }>("SELECT name, checksum FROM public.schema_migrations ORDER BY name"),
  ]);
  const appliedByName = new Map(applied.rows.map(({ name, checksum }) => [name, checksum]));
  for (const { name, checksum } of manifest) {
    if (appliedByName.get(name) !== checksum) {
      throw new Error(`Target migration ${name} is missing or has a different checksum`);
    }
  }
  if (appliedByName.size !== manifest.length) {
    throw new Error("Target contains migration records that are absent from this importer build");
  }
};

const ensureTargetIsEmpty = async (target: PoolClient) => {
  const tables = await target.query<{ quoted_name: string }>(`
    SELECT quote_ident(tablename) AS quoted_name
    FROM pg_catalog.pg_tables
    WHERE schemaname = 'public'
      AND tablename <> 'schema_migrations'
    ORDER BY tablename
  `);
  const nonempty: string[] = [];
  for (const { quoted_name: table } of tables.rows) {
    const result = await target.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.${table}`);
    const count = Number(result.rows[0]?.count);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Target table count is invalid for public.${table}: ${result.rows[0]?.count}`);
    }
    if (count !== 0) nonempty.push(table);
  }
  if (nonempty.length > 0) {
    throw new Error(`Import refused because target tables contain rows: ${nonempty.join(", ")}`);
  }
};

const validateSourceQueries = async (source: PoolClient) => {
  for (const spec of specs) {
    await source.query(`EXPLAIN ${spec.select}`);
    await source.query(`EXPLAIN ${spec.count}`);
  }

  await source.query(`
    EXPLAIN
    SELECT p.id, p.user_id, p.role, p.display_name, p.created_at, p.supervisor_id, p.vendedor_id, p.nome,
           p.can_access_next_route_dashboard, p.updated_at, p.deleted_at, p.is_inactive
    FROM public.profiles p
    ORDER BY p.id
  `);
  await source.query("EXPLAIN SELECT id, email FROM auth.users ORDER BY id");
  await source.query(`
    EXPLAIN
    SELECT DISTINCT assigned_to_name
    FROM public.visits
    WHERE assigned_to_name IS NOT NULL
    ORDER BY assigned_to_name
  `);
};

const validateSourceRelationInventory = async (source: PoolClient) => {
  const inventory = await source.query<{ relation_name: string }>(`
    SELECT namespace.nspname || '.' || relation.relname AS relation_name
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE (namespace.nspname = 'public'
       OR (namespace.nspname = 'auth' AND relation.relname = 'users'))
      AND relation.relkind IN ('r', 'p', 'f', 'm')
      AND (relation.relkind IN ('f', 'm') OR NOT relation.relispartition)
    ORDER BY relation_name
  `);
  const actualSourceRelations = new Set(inventory.rows.map(({ relation_name }) => relation_name));
  const missingRelations = [...expectedSourceRelations].filter((relation) => !actualSourceRelations.has(relation)).sort();
  const unreviewedRelations = [...actualSourceRelations].filter((relation) => !expectedSourceRelations.has(relation)).sort();

  if (missingRelations.length > 0 || unreviewedRelations.length > 0) {
    throw new Error(
      `Source relation inventory differs from the reviewed import manifest. Missing: ${missingRelations.join(", ") || "none"}. Unreviewed: ${unreviewedRelations.join(", ") || "none"}.`,
    );
  }
};

const validateSourceAuthCredentials = async (source: PoolClient) => {
  const result = await source.query<{
    invalid_email_count: string;
    invalid_password_hash_count: string;
    duplicate_email_group_count: string;
  }>(`
    SELECT
      count(*) FILTER (WHERE email IS NULL OR btrim(email) = '')::text AS invalid_email_count,
      count(*) FILTER (
        WHERE encrypted_password IS NULL
           OR encrypted_password !~ '^[$]2[aby][$][0-9]{2}[$][./A-Za-z0-9]{53}$'
      )::text AS invalid_password_hash_count,
      (
        SELECT count(*)::text
        FROM (
          SELECT lower(email)
          FROM auth.users
          WHERE email IS NOT NULL
          GROUP BY lower(email)
          HAVING count(*) > 1
        ) AS duplicate_emails
      ) AS duplicate_email_group_count
    FROM auth.users
  `);
  const { invalid_email_count, invalid_password_hash_count, duplicate_email_group_count } = result.rows[0];
  if (invalid_email_count !== "0" || invalid_password_hash_count !== "0" || duplicate_email_group_count !== "0") {
    throw new Error(
      `Source auth credentials are incompatible with native login: invalid emails=${invalid_email_count}, invalid bcrypt hashes=${invalid_password_hash_count}, case-insensitive duplicate email groups=${duplicate_email_group_count}`,
    );
  }
};

const importSpec = async (source: PoolClient, target: PoolClient, spec: ImportSpec): Promise<ImportTableResult> => {
  const expectedCount = await fetchScalarCount(source, spec.count);
  const cursorName = `odontoart_import_${specs.indexOf(spec)}`;
  await source.query(`DECLARE ${cursorName} NO SCROLL CURSOR FOR ${spec.select}`);
  let imported = 0;
  const sourceHash = createHash("sha256");

  try {
    while (true) {
      const fetched = await source.query<Row>(`FETCH FORWARD ${BATCH_SIZE} FROM ${cursorName}`);
      if (fetched.rows.length === 0) break;
      for (const row of fetched.rows) updateDigest(sourceHash, row, spec.columns);
      await insertRows(target, spec.targetTable, spec.columns, fetched.rows);
      imported += fetched.rows.length;
    }
  } catch (error) {
    try {
      await source.query(`CLOSE ${cursorName}`);
    } catch (closeError) {
      throw new AggregateError([error, closeError], `Import cursor ${cursorName} failed and could not be closed`);
    }
    throw error;
  }
  await source.query(`CLOSE ${cursorName}`);

  if (imported !== expectedCount) {
    throw new Error(`${spec.sourceTable} row count changed or was not fully read: expected ${expectedCount}, imported ${imported}`);
  }

  const targetCount = await fetchTargetCount(target, spec.targetTable);
  if (targetCount !== expectedCount) {
    throw new Error(`${spec.targetTable} target count mismatch: expected ${expectedCount}, found ${targetCount}`);
  }

  const targetCursor = `${cursorName}_target`;
  await target.query(`DECLARE ${targetCursor} NO SCROLL CURSOR FOR SELECT ${spec.columns.join(", ")} FROM public.${spec.targetTable} ORDER BY ${spec.orderBy}`);
  const targetHash = createHash("sha256");
  let verified = 0;
  try {
    while (true) {
      const fetched = await target.query<Row>(`FETCH FORWARD ${BATCH_SIZE} FROM ${targetCursor}`);
      if (fetched.rows.length === 0) break;
      for (const row of fetched.rows) updateDigest(targetHash, row, spec.columns);
      verified += fetched.rows.length;
    }
  } catch (error) {
    try {
      await target.query(`CLOSE ${targetCursor}`);
    } catch (closeError) {
      throw new AggregateError([error, closeError], `Verification cursor ${targetCursor} failed and could not be closed`);
    }
    throw error;
  }
  await target.query(`CLOSE ${targetCursor}`);

  const sourceDigest = sourceHash.digest("hex");
  const targetDigest = targetHash.digest("hex");
  if (verified !== expectedCount || sourceDigest !== targetDigest) {
    throw new Error(`${spec.targetTable} content verification failed: source rows ${expectedCount}, target rows ${verified}, digest match ${sourceDigest === targetDigest}`);
  }

  return { source: spec.sourceTable, target: spec.targetTable, count: imported, digest: sourceDigest };
};

const importProfiles = async (source: PoolClient, target: PoolClient, accountByEmail: Map<string, string>): Promise<ImportTableResult> => {
  const sourceProfiles = await source.query<Row>(`
    SELECT id, user_id, role, display_name, created_at, supervisor_id, vendedor_id, nome,
           can_access_next_route_dashboard, updated_at, deleted_at, is_inactive
    FROM public.profiles
    ORDER BY id
  `);
  const profileColumns = ["id", "user_id", "role", "display_name", "created_at", "supervisor_id", "vendedor_id", "nome", "can_access_next_route_dashboard", "updated_at", "deleted_at", "is_inactive"] as const;
  const normalizedSourceProfiles: Row[] = sourceProfiles.rows.map((profile): Row => ({ ...profile, is_inactive: false }));
  const existingUserIds = new Set(sourceProfiles.rows.map(({ user_id }) => String(user_id)));
  const sourceUsers = await source.query<{ id: string; email: string }>("SELECT id, email FROM auth.users ORDER BY id");
  const usersWithoutProfiles = sourceUsers.rows.filter(({ id }) => !existingUserIds.has(id));
  const expectedMissingEmails = new Set(missingSellerProfiles.map(({ email }) => email));
  const actualMissingEmails = new Set(usersWithoutProfiles.map(({ email }) => email.toLowerCase()));

  if (usersWithoutProfiles.length !== missingSellerProfiles.length
    || [...expectedMissingEmails].some((email) => !actualMissingEmails.has(email))) {
    throw new Error(`Source profile gap differs from the confirmed seller mappings: ${usersWithoutProfiles.length} accounts have no profile`);
  }

  const profileById = new Map(sourceProfiles.rows.map((profile) => [String(profile.id), profile]));
  const managers = new Map<string, string>();
  for (const mapping of missingSellerProfiles) {
    const candidates = sourceProfiles.rows.filter((profile) =>
      profile.role === "SUPERVISOR"
      && [profile.display_name, profile.nome].some((name) => normalizeName(typeof name === "string" ? name : null) === mapping.supervisorName),
    );
    if (candidates.length !== 1) {
      throw new Error(`Expected one supervisor profile named ${mapping.supervisorName}; found ${candidates.length}`);
    }
    managers.set(mapping.email, String(candidates[0].id));
  }

  const nonVendorProfiles = sourceProfiles.rows.filter((profile) => profile.role !== "VENDEDOR");
  const vendorProfiles = sourceProfiles.rows.filter((profile) => profile.role === "VENDEDOR");
  const normalizedNonVendorProfiles: Row[] = nonVendorProfiles.map((profile): Row => ({ ...profile, is_inactive: false }));
  const normalizedVendorProfiles: Row[] = vendorProfiles.map((profile): Row => ({ ...profile, is_inactive: false }));
  await insertRows(target, "profiles", profileColumns, normalizedNonVendorProfiles);
  await insertRows(target, "profiles", profileColumns, normalizedVendorProfiles);

  const sourceProfileDigest = digestRows(normalizedSourceProfiles, profileColumns);
  const targetExistingProfiles = await target.query<Row>(
    `SELECT ${profileColumns.join(", ")} FROM public.profiles WHERE user_id = ANY($1::uuid[]) ORDER BY id`,
    [sourceProfiles.rows.map(({ user_id }) => user_id)],
  );
  if (digestRows(targetExistingProfiles.rows, profileColumns) !== sourceProfileDigest) {
    throw new Error("Existing profile content verification failed after import");
  }

  for (const mapping of missingSellerProfiles) {
    const userId = accountByEmail.get(mapping.email);
    const supervisorId = managers.get(mapping.email);
    if (!userId || !supervisorId || !profileById.has(supervisorId)) {
      throw new Error(`Confirmed seller mapping could not be resolved for ${mapping.email}`);
    }

    const sourceNames = await source.query<{ assigned_to_name: string }>(
      `SELECT DISTINCT assigned_to_name
       FROM public.visits
       WHERE assigned_to_user_id = $1::uuid AND assigned_to_name IS NOT NULL
       ORDER BY assigned_to_name`,
      [userId],
    );
    const normalizedNames = new Map<string, string>();
    for (const { assigned_to_name } of sourceNames.rows) {
      const normalized = normalizeName(assigned_to_name);
      if (normalized) normalizedNames.set(normalized, assigned_to_name.trim().replace(/\s+/g, " "));
    }
    if (normalizedNames.size !== 1) {
      throw new Error(`Expected one unambiguous assigned visit name for ${mapping.email}; found ${normalizedNames.size}`);
    }

    const [displayName, originalName] = [...normalizedNames.entries()][0];
    await target.query(
      `INSERT INTO public.profiles
         (id, user_id, role, display_name, supervisor_id, nome, can_access_next_route_dashboard, is_inactive)
       VALUES ($1, $2, 'VENDEDOR', $3, $4, $5, false, false)`,
      [randomUUID(), userId, displayName, supervisorId, originalName],
    );
    const insertedProfile = await target.query<{
      role: string;
      display_name: string;
      supervisor_id: string;
      nome: string;
      is_inactive: boolean;
    }>(
      "SELECT role, display_name, supervisor_id, nome, is_inactive FROM public.profiles WHERE user_id = $1::uuid",
      [userId],
    );
    const profile = insertedProfile.rows[0];
    if (!profile || profile.role !== "VENDEDOR" || profile.display_name !== displayName
      || profile.supervisor_id !== supervisorId || profile.nome !== originalName || profile.is_inactive) {
      throw new Error(`Created seller profile failed content verification for ${mapping.email}`);
    }
  }

  const expectedCount = sourceProfiles.rows.length + missingSellerProfiles.length;
  const targetCount = await fetchTargetCount(target, "profiles");
  if (targetCount !== expectedCount) {
    throw new Error(`profiles target count mismatch: expected ${expectedCount}, found ${targetCount}`);
  }
  const completeProfileRows = await target.query<Row>(
    `SELECT ${profileColumns.join(", ")} FROM public.profiles ORDER BY id`,
  );
  const digest = digestRows(completeProfileRows.rows, profileColumns);
  if (completeProfileRows.rows.length !== expectedCount) {
    throw new Error(`profiles content verification failed: expected ${expectedCount}, found ${completeProfileRows.rows.length}`);
  }
  return { source: "public.profiles + 2 confirmed seller profiles", target: "profiles", count: expectedCount, digest };
};

const runImport = async () => {
  const sourceDatabaseUrl = z.string().url().parse((await readFile(sourceDatabaseUrlFile, "utf8")).trim());
  assertSourceProject(sourceDatabaseUrl);
  const sourceDatabaseCa = (await readFile(sourceDatabaseCaFile, "utf8")).trim();
  if (!sourceDatabaseCa.includes("-----BEGIN CERTIFICATE-----") || !sourceDatabaseCa.includes("-----END CERTIFICATE-----")) {
    throw new Error("Supabase source CA file must contain a PEM-encoded certificate");
  }
  const sourcePool = new Pool({
    connectionString: sourceDatabaseUrl,
    max: 1,
    ssl: { ca: sourceDatabaseCa, rejectUnauthorized: true },
    application_name: "odontoart-migration-readonly-import",
  });
  const targetPool = createDatabasePool();
  let source: PoolClient | undefined;
  let target: PoolClient | undefined;
  let sourceTransactionOpen = false;
  let targetTransactionOpen = false;
  let currentSpec = "source snapshot initialization";
  const tableResults: ImportTableResult[] = [];
  let exclusionResults: ImportExclusionResult[] = [];
  let sourceSnapshotAt = "";
  let sourceSnapshotId = "";

  try {
    source = await sourcePool.connect();
    target = await targetPool.connect();
    await source.query("SET TIME ZONE 'UTC'");
    await target.query("SET TIME ZONE 'UTC'");
    await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    sourceTransactionOpen = true;
    currentSpec = "capture source snapshot identity";
    const snapshotResult = await source.query<{ snapshot_at: string; snapshot_id: string }>(
      "SELECT clock_timestamp()::text AS snapshot_at, pg_current_snapshot()::text AS snapshot_id",
    );
    sourceSnapshotAt = snapshotResult.rows[0].snapshot_at;
    sourceSnapshotId = snapshotResult.rows[0].snapshot_id;
    await target.query("BEGIN");
    targetTransactionOpen = true;
    await target.query("SELECT pg_advisory_xact_lock($1)", [IMPORT_LOCK_KEY]);
    await validateTargetSchema(target);
    await ensureTargetIsEmpty(target);
    currentSpec = "source relation inventory";
    await validateSourceRelationInventory(source);
    currentSpec = "source authentication credential compatibility";
    await validateSourceAuthCredentials(source);
    currentSpec = "capture intentionally excluded source row counts";
    exclusionResults = await captureImportExclusions(source);
    currentSpec = "source schema preflight";
    await validateSourceQueries(source);

    currentSpec = "public.audit_logs retention validation";
    const auditRowsWithoutTimestamp = await fetchScalarCount(
      source,
      "SELECT count(*)::text AS count FROM public.audit_logs WHERE created_at IS NULL",
    );
    if (auditRowsWithoutTimestamp > 0) {
      throw new Error(`Audit history contains ${auditRowsWithoutTimestamp} rows without a timestamp; 14-day retention cannot be verified safely`);
    }

    const userSpec = specs[0];
    currentSpec = userSpec.sourceTable;
    const userResult = await importSpec(source, target, userSpec);
    tableResults.push(userResult);
    const userCount = userResult.count;
    const users = await source.query<{ id: string; email: string }>("SELECT id, email FROM auth.users ORDER BY id");
    const accountByEmail = new Map(users.rows.map(({ id, email }) => [email.toLowerCase(), id]));
    if (accountByEmail.size !== userCount) {
      throw new Error("Source auth user IDs and emails are not unique; import cannot safely map profiles");
    }

    for (const spec of specs.slice(1, 2)) {
      currentSpec = spec.sourceTable;
      tableResults.push(await importSpec(source, target, spec));
    }

    currentSpec = "public.profiles";
    tableResults.push(await importProfiles(source, target, accountByEmail));

    for (const spec of specs.slice(2)) {
      currentSpec = spec.sourceTable;
      tableResults.push(await importSpec(source, target, spec));
    }

    currentSpec = "durable import verification ledger";
    const runResult = await target.query<{ id: string }>(
      `INSERT INTO public.data_import_runs (source_project, source_snapshot_at, source_snapshot, validated_at, status)
       VALUES ($1, $2, $3, clock_timestamp(), 'COMPLETED')
       RETURNING id`,
      [SOURCE_PROJECT, sourceSnapshotAt, sourceSnapshotId],
    );
    const runId = runResult.rows[0].id;
    for (const result of tableResults) {
      await target.query(
        `INSERT INTO public.data_import_table_stats
           (run_id, source_relation, target_relation, row_count, content_sha256)
         VALUES ($1, $2, $3, $4, $5)`,
        [runId, result.source, result.target, result.count, result.digest],
      );
    }
    for (const result of exclusionResults) {
      await target.query(
        `INSERT INTO public.data_import_exclusions (run_id, source_relation, row_count, reason)
         VALUES ($1, $2, $3, $4)`,
        [runId, result.sourceRelation, result.rowCount, result.reason],
      );
    }

    currentSpec = "erp_sync_manual_logs identity sequence";
    await target.query(`
      SELECT setval(
        pg_get_serial_sequence('public.erp_sync_manual_logs', 'id'),
        COALESCE((SELECT max(id) FROM public.erp_sync_manual_logs), 1),
        EXISTS (SELECT 1 FROM public.erp_sync_manual_logs)
      )
    `);

    for (const table of ["kpi_import_rows", "kpi_import_unvalidated_codes"]) {
      currentSpec = `${table} identity sequence`;
      await target.query(`
        SELECT setval(
          pg_get_serial_sequence('public.${table}', 'id'),
          COALESCE((SELECT max(id) FROM public.${table}), 1),
          EXISTS (SELECT 1 FROM public.${table})
        )
      `);
    }

    await source.query("COMMIT");
    sourceTransactionOpen = false;
    await target.query("COMMIT");
    targetTransactionOpen = false;
    process.stdout.write(`${JSON.stringify({ event: "import_committed", run_id: runId, source_project: SOURCE_PROJECT, source_snapshot_at: sourceSnapshotAt, source_snapshot: sourceSnapshotId })}\n`);
    for (const result of tableResults) {
      process.stdout.write(`${JSON.stringify({ source: result.source, target: result.target, imported: result.count, content_sha256: result.digest })}\n`);
    }
    for (const result of exclusionResults) {
      process.stdout.write(`${JSON.stringify({ source: result.sourceRelation, excluded: result.rowCount, reason: result.reason })}\n`);
    }
    process.stdout.write("Import completed and committed. Source connection was read-only.\n");
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const client of [target, source]) {
      const transactionOpen = client === target ? targetTransactionOpen : sourceTransactionOpen;
      if (!client || !transactionOpen) continue;
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError([error, ...rollbackErrors], `Import failed at ${currentSpec}; one or more transactions could not be rolled back`);
    }
    throw new Error(`Import failed at ${currentSpec}`, { cause: error });
  } finally {
    source?.release();
    target?.release();
    await Promise.all([sourcePool.end(), targetPool.end()]);
  }
};

runImport().catch((error: unknown) => {
  process.stderr.write("Native migration import failed. No source writes were issued.\n");
  process.stderr.write(`${formatErrorChain(error)}\n`);
  process.exitCode = 1;
});
