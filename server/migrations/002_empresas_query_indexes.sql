CREATE INDEX visits_empresa_assigned_user_idx
    ON visits (empresa_id, assigned_to_user_id);

CREATE INDEX visits_empresa_assigned_name_idx
    ON visits (empresa_id, assigned_to_name)
    WHERE assigned_to_name IS NOT NULL;

CREATE INDEX empresas_name_id_order_idx
    ON empresas (empresa ASC NULLS LAST, id ASC);
