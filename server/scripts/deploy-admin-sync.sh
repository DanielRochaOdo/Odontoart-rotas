#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

# Deploy the reviewed monthly KPI change to the existing native production stack.
# Usage: bash server/scripts/deploy-admin-sync.sh /absolute/backup/directory
# Recheck an already deployed stack without migrations/builds: add --verify-only
project=odontoart-native-prod-20261201
database_container="$project-database-1"
gateway_container="$project-api-edge-1"
target_migration=021_kpi_monthly_periods.sql
server_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
backup_root="${1:-}"
verify_only=false
if [[ "$backup_root" == --verify-only ]]; then
  verify_only=true
elif [[ "$backup_root" != /* ]]; then
  printf 'Informe uma pasta absoluta para o backup ou --verify-only.\n' >&2
  exit 1
fi
phase=preflight
trap 'printf "Deploy interrompido na etapa %s, linha %s. Nenhuma recuperacao automatica foi executada.\n" "$phase" "$LINENO" >&2' ERR

cd "$server_dir"
test -f "migrations/$target_migration"
[[ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$database_container")" = "$project" ]]
[[ "$(docker inspect --format '{{.State.Running}}' "$database_container")" = true ]]
[[ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$gateway_container")" = "$project" ]]
if [[ "$verify_only" == false ]]; then
  test -f .env
  compose=(docker compose -p "$project" --env-file .env -f compose.yaml -f compose.api-edge.yaml)
  "${compose[@]}" config --quiet
  docker compose up --help | grep -q -- '--wait-timeout'

  # Check the live manifest before backups, builds or schema changes. The regular
  # runner applies every pending migration; 020 must already be applied.
  applied_manifest="$(docker exec "$database_container" sh -ec \
    'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -At -F " " -c "SELECT name, checksum FROM public.schema_migrations ORDER BY name"')"
  [[ -n "$applied_manifest" ]]
  declare -A applied=()
  while read -r name checksum; do
    applied["$name"]="$checksum"
    if [[ ! -f "migrations/$name" ]]; then
      printf 'Migration do banco ausente no codigo: %s\n' "$name" >&2
      exit 1
    fi
  done <<< "$applied_manifest"

  pending=()
  for file in migrations/[0-9][0-9][0-9]_*.sql; do
    name="${file##*/}"
    if [[ -n "${applied[$name]+exists}" ]]; then
      checksum="$(sha256sum "$file")"
      if [[ "${checksum%% *}" != "${applied[$name]}" ]]; then
        printf 'Checksum divergente da migration ja aplicada: %s\n' "$name" >&2
        exit 1
      fi
    elif [[ "$name" != 019_admin_role.sql && "$name" != "$target_migration" ]]; then
      pending+=("$name")
    fi
  done
  if (( ${#pending[@]} )); then
    printf 'Ha migrations anteriores pendentes. Revise antes deste deploy:\n' >&2
    printf '  %s\n' "${pending[@]}" >&2
    exit 1
  fi

  phase=backup
  backup_dir="$backup_root/kpi-monthly-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p -- "$backup_root"
  mkdir -- "$backup_dir"
  printf 'Backup: %s\n' "$backup_dir"
  docker exec "$database_container" sh -ec \
    'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' \
    > "$backup_dir/database.dump"
  docker exec -i "$database_container" pg_restore --list \
    < "$backup_dir/database.dump" > "$backup_dir/database.contents"
  (cd "$backup_dir" && sha256sum database.dump > database.dump.sha256 && sha256sum --check database.dump.sha256)
  printf '%s\n' "$applied_manifest" > "$backup_dir/migrations-before.txt"
  docker inspect --format '{{.Name}} {{.Image}}' "$project-api-public-1" "$project-kpi-worker-1" \
    > "$backup_dir/images-before.txt"

  phase=build
  "${compose[@]}" --profile migration build api-public kpi-worker migrator

  phase=migration
  "${compose[@]}" --profile migration run --rm --no-deps migrator

  phase=update
  # Keep the current database, its volume and the gateway's existing TLS mounts.
  "${compose[@]}" up -d --no-deps --wait --wait-timeout 180 api-public kpi-worker
  docker exec "$gateway_container" nginx -t
  docker exec "$gateway_container" nginx -s reload
fi

phase=verification
# Reload only signals the Nginx master. Wait for the proxy path to answer,
# rather than treating the first request during worker replacement as final.
# Only readiness reads are retried; every failed attempt remains visible.
deadline=$((SECONDS + 60))
gateway_ready=false
attempt=0
while (( SECONDS < deadline )); do
  attempt=$((attempt + 1))
  remaining=$((deadline - SECONDS))
  (( remaining > 0 )) || break
  probe_timeout=5
  (( remaining >= probe_timeout )) || probe_timeout=$remaining
  printf 'Verificando gateway (tentativa %s)...\n' "$attempt"
  if docker exec "$gateway_container" wget -qO- -T "$probe_timeout" -t 1 http://127.0.0.1:8080/health/ready; then
    printf '\nGateway respondeu com sucesso.\n'
    gateway_ready=true
    break
  fi
  printf 'Gateway ainda indisponivel; falha acima preservada.\n' >&2
  if (( SECONDS + 2 < deadline )); then sleep 2; else break; fi
done
if [[ "$gateway_ready" != true ]]; then
  printf 'Gateway nao ficou pronto na janela de 60s. Coletando diagnostico; deploy NAO confirmado.\n' >&2
  docker inspect --format '{{.Name}} status={{.State.Status}} reinicios={{.RestartCount}}' "$project-api-public-1" "$gateway_container"
  if ! docker exec "$gateway_container" wget -S -O- -T 5 -t 1 http://api-public:3000/health/ready; then
    printf 'A chamada direta do gateway para a API tambem falhou.\n' >&2
  fi
  docker logs --since 5m --tail 60 "$project-api-public-1"
  docker logs --since 5m --tail 60 "$gateway_container"
  exit 1
fi
docker exec -i "$database_container" sh -ec \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <<'SQL'
DO $verification$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations WHERE name = '019_admin_role.sql'
  ) THEN
    RAISE EXCEPTION 'Migration 019_admin_role.sql is missing after deployment';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = 'public.user_role'::regtype AND enumlabel = 'ADMIN'
  ) THEN
    RAISE EXCEPTION 'ADMIN is missing from public.user_role after deployment';
  END IF;
  IF to_regprocedure('public.guard_admin_role_assignment()') IS NULL THEN
    RAISE EXCEPTION 'public.guard_admin_role_assignment() is missing after deployment';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations WHERE name = '020_general_erp_sync.sql'
  ) OR to_regclass('public.erp_sync_runs') IS NULL
    OR to_regclass('public.erp_sync_run_items') IS NULL
    OR to_regclass('public.erp_company_adjustments') IS NULL THEN
    RAISE EXCEPTION 'General Sync migration or tables are missing after deployment';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations WHERE name = '021_kpi_monthly_periods.sql'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'kpi_movimentos_mensais' AND column_name = 'period_end_date'
  ) THEN
    RAISE EXCEPTION 'Monthly KPI migration or period columns are missing after deployment';
  END IF;
END;
$verification$;
SELECT name, applied_at FROM public.schema_migrations WHERE name IN ('019_admin_role.sql', '020_general_erp_sync.sql', '021_kpi_monthly_periods.sql') ORDER BY name;
SELECT enumlabel FROM pg_enum WHERE enumtypid = 'public.user_role'::regtype ORDER BY enumsortorder;
SELECT to_regprocedure('public.guard_admin_role_assignment()') AS admin_guard;
SQL
docker ps --filter "label=com.docker.compose.project=$project" --format 'table {{.Names}}\t{{.Status}}'
if [[ "$verify_only" == true ]]; then
  printf 'Verificacao Linux concluida. Servicos e migrations existentes conferidos; nenhuma alteracao aplicada.\n'
else
  printf 'Deploy Linux concluido. Backup: %s\nNenhuma conta foi promovida a ADMIN.\n' "$backup_dir"
fi
