ALTER TABLE public.queue_release_controls
    ADD COLUMN removed_at timestamptz,
    ADD COLUMN removal_reason text,
    ADD CONSTRAINT queue_release_controls_removal_pair_check
        CHECK ((removed_at IS NULL) = (removal_reason IS NULL));
