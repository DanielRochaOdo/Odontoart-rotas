DROP INDEX empresas_dedupe_key_unique_idx;

CREATE UNIQUE INDEX empresas_dedupe_key_unique_idx
    ON empresas (dedupe_key)
    WHERE dedupe_key IS NOT NULL AND deleted_at IS NULL;
