ALTER TABLE public.queue_release_controls
    DROP CONSTRAINT queue_release_controls_state_check;

ALTER TABLE public.queue_release_controls
    ADD CONSTRAINT queue_release_controls_state_check
    CHECK (state IN (
        'PENDING_WAIT',
        'RELEASE_PENDING',
        'READY_AUTO',
        'RELEASED_MANUAL',
        'BLOCKED_MANUAL'
    ));
