#!/usr/bin/env bash
set -euo pipefail

# Regression checks use shell doubles only: never contact Docker or a database.
test_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${1:-}" == --case ]]; then
  scenario="$2"
  probe_count=0
  sql_count=0
  docker() {
    case "$1" in
      inspect)
        case "$3" in
          *com.docker.compose.project*) printf 'odontoart-native-prod-20261201\n' ;;
          *State.Running*) printf 'true\n' ;;
          *) printf 'mock container status=running reinicios=0\n' ;;
        esac
        ;;
      exec)
        if [[ "$2" == -i ]]; then
          sql_count=$((sql_count + 1))
          sql="$(cat)"
          [[ "$sql" == *020_general_erp_sync.sql* && "$sql" == *guard_admin_role_assignment* ]] || return 91
          if [[ "$scenario" == sql-failure ]]; then
            printf 'ERROR: General Sync migration or tables are missing after deployment\n' >&2
            return 1
          fi
          printf 'SQL verification passed\n'
        elif [[ "${*: -1}" == http://127.0.0.1:8080/health/ready ]]; then
          probe_count=$((probe_count + 1))
          if [[ "$scenario" == persistent || ( "$scenario" == transient && "$probe_count" == 1 ) ]]; then
            printf 'wget: server returned error: HTTP/1.1 502 Bad Gateway\n' >&2
            return 1
          fi
          printf '{"status":"ok","database":"ok"}\n'
        elif [[ "${*: -1}" == http://api-public:3000/health/ready ]]; then
          printf 'DIRECT_API_OK\n'
        else
          printf 'Unexpected Docker exec; test refuses mutations: %s\n' "$*" >&2
          return 92
        fi
        ;;
      logs) printf 'DIAGNOSTIC_LOG %s\n' "${*: -1}" ;;
      ps) printf 'Existing production containers\n' ;;
      *) printf 'Unexpected Docker operation; test refuses mutations: %s\n' "$*" >&2; return 93 ;;
    esac
  }
  # Advance Bash's elapsed clock to exercise the entire deadline without waits.
  sleep() { SECONDS=$((SECONDS + $1)); }
  source "$test_dir/../scripts/deploy-admin-sync.sh" --verify-only
  [[ "$sql_count" == 1 ]]
  if [[ "$scenario" == transient ]]; then [[ "$probe_count" == 2 ]]; else [[ "$probe_count" == 1 ]]; fi
  printf 'CASE_PASSED\n'
  exit 0
fi

for scenario in healthy transient persistent sql-failure; do
  if output="$(bash "$test_dir/deploy-admin-sync.test.sh" --case "$scenario" 2>&1)"; then status=0; else status=$?; fi
  case "$scenario" in
    healthy|transient)
      [[ "$status" == 0 && "$output" == *CASE_PASSED* && "$output" == *'Verificacao Linux concluida'* ]] || { printf '%s\n' "$output"; exit 1; }
      if [[ "$scenario" == transient ]]; then [[ "$output" == *'502 Bad Gateway'* && "$output" == *'tentativa 2'* ]]; fi
      ;;
    persistent)
      [[ "$status" != 0 && "$output" == *'deploy NAO confirmado'* && "$output" == *DIRECT_API_OK* && "$output" == *DIAGNOSTIC_LOG* && "$output" != *'SQL verification passed'* && "$output" != *'Verificacao Linux concluida'* ]] || { printf '%s\n' "$output"; exit 1; }
      ;;
    sql-failure)
      [[ "$status" != 0 && "$output" == *'migration or tables are missing'* && "$output" != *'Verificacao Linux concluida'* ]] || { printf '%s\n' "$output"; exit 1; }
      ;;
  esac
  printf 'PASS %s\n' "$scenario"
done
