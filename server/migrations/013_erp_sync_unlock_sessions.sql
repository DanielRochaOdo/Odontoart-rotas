CREATE TABLE public.erp_sync_unlock_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX erp_sync_unlock_sessions_user_idx
    ON public.erp_sync_unlock_sessions (user_id, expires_at DESC);

CREATE INDEX erp_sync_unlock_sessions_active_idx
    ON public.erp_sync_unlock_sessions (expires_at DESC)
    WHERE revoked_at IS NULL;
