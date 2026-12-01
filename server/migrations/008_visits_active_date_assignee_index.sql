CREATE INDEX visits_active_date_assignee_idx
    ON public.visits (visit_date, assigned_to_user_id)
    WHERE deleted_at IS NULL;
