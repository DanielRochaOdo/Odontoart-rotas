-- Banco nativo PostgreSQL. Execute após a migration 019_admin_role.sql,
-- usando o proprietário da tabela profiles (credencial de migration).
-- Substitua somente o e-mail abaixo. Nenhuma conta é promovida automaticamente.
BEGIN;
DO $$
DECLARE
  target_email text := 'SUBSTITUA_PELO_EMAIL_DA_CONTA';
  target_user_id uuid;
BEGIN
  SELECT id INTO STRICT target_user_id
  FROM public.app_users WHERE lower(email) = lower(target_email);

  UPDATE public.profiles
  SET role = 'ADMIN', supervisor_id = NULL, vendedor_id = NULL, updated_at = now()
  WHERE user_id = target_user_id AND deleted_at IS NULL AND is_inactive = false;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A conta % não possui um perfil ativo', target_email;
  END IF;

  UPDATE public.app_sessions SET revoked_at = now()
  WHERE user_id = target_user_id AND revoked_at IS NULL;
END;
$$;
COMMIT;
