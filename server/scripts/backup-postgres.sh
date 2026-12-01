#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$script_dir/.."

if [[ -z "${POSTGRES_BACKUP_DIR:-}" ]]; then
  printf '%s\n' 'POSTGRES_BACKUP_DIR must be set to an existing absolute backup directory.' >&2
  exit 2
fi

if [[ "$POSTGRES_BACKUP_DIR" != /* ]]; then
  printf '%s\n' 'POSTGRES_BACKUP_DIR must be an absolute path.' >&2
  exit 2
fi

backup_dir="${POSTGRES_BACKUP_DIR%/}"
if [[ ! -d "$backup_dir" || ! -w "$backup_dir" ]]; then
  printf 'Backup directory must exist and be writable: %s\n' "$backup_dir" >&2
  exit 2
fi

umask 077
exec 9>"$backup_dir/.odontoart-backup.lock"
if ! flock -n 9; then
  printf '%s\n' 'Another Odontoart database backup is running.' >&2
  exit 1
fi

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_path="$backup_dir/odontoart-$timestamp.dump"
checksum_path="$backup_path.sha256"
if [[ -e "$backup_path" || -e "$checksum_path" ]]; then
  printf 'Backup output already exists for timestamp %s. Refusing to overwrite it.\n' "$timestamp" >&2
  exit 1
fi

temporary_archive="$(mktemp "$backup_dir/.odontoart-$timestamp.XXXXXX")"
temporary_checksum=""
cleanup() {
  if [[ -n "$temporary_archive" && -e "$temporary_archive" ]]; then
    rm -- "$temporary_archive"
  fi
  if [[ -n "$temporary_checksum" && -e "$temporary_checksum" ]]; then
    rm -- "$temporary_checksum"
  fi
}
trap cleanup EXIT

docker compose --env-file .env exec -T database sh -ec \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump --host=127.0.0.1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --format=custom' \
  > "$temporary_archive"

docker compose --env-file .env exec -T database pg_restore --list \
  < "$temporary_archive" > /dev/null

checksum_line="$(sha256sum -- "$temporary_archive")"
checksum="${checksum_line%% *}"
temporary_checksum="$(mktemp "$backup_dir/.odontoart-$timestamp.XXXXXX")"
printf '%s  %s\n' "$checksum" "$(basename -- "$backup_path")" > "$temporary_checksum"

mv --no-clobber -- "$temporary_archive" "$backup_path"
if [[ -e "$temporary_archive" ]]; then
  printf 'Backup output appeared during creation; refusing to overwrite: %s\n' "$backup_path" >&2
  exit 1
fi
temporary_archive=""

mv --no-clobber -- "$temporary_checksum" "$checksum_path"
if [[ -e "$temporary_checksum" ]]; then
  printf 'Checksum output appeared during creation; backup exists without a published checksum: %s\n' "$backup_path" >&2
  exit 1
fi
temporary_checksum=""

printf 'Backup archive: %s\n' "$backup_path"
printf 'SHA-256: %s\n' "$checksum"
