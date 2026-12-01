CREATE TABLE data_import_exclusions (
    run_id uuid NOT NULL REFERENCES data_import_runs(id) ON DELETE CASCADE,
    source_relation text NOT NULL,
    row_count bigint NOT NULL CHECK (row_count >= 0),
    reason text NOT NULL CHECK (length(trim(reason)) > 0),
    PRIMARY KEY (run_id, source_relation)
);
