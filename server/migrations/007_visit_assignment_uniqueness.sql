CREATE UNIQUE INDEX visits_empresa_assignee_date_unique_idx
    ON public.visits (empresa_id, assigned_to_user_id, visit_date);
