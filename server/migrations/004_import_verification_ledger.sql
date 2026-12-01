CREATE TABLE data_import_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_project text NOT NULL,
    source_snapshot_at timestamptz NOT NULL,
    source_snapshot text NOT NULL,
    validated_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status = 'COMPLETED')
);

CREATE TABLE data_import_table_stats (
    run_id uuid NOT NULL REFERENCES data_import_runs(id) ON DELETE CASCADE,
    source_relation text NOT NULL,
    target_relation text NOT NULL,
    row_count bigint NOT NULL CHECK (row_count >= 0),
    content_sha256 char(64) NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (run_id, target_relation)
);
