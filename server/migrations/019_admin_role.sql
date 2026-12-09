ALTER TYPE public.user_role ADD VALUE 'ADMIN';

-- Text comparison permits this constraint in the same transaction as ADD VALUE.
ALTER TABLE public.profiles ADD CONSTRAINT profiles_admin_no_parent
  CHECK (role::text <> 'ADMIN' OR (supervisor_id IS NULL AND vendedor_id IS NULL));

-- Assigning/removing ADMIN requires direct SQL under the table owner.
CREATE FUNCTION public.guard_admin_role_assignment()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  changes_admin boolean;
  profile_owner oid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    changes_admin := NEW.role::text = 'ADMIN';
  ELSE
    changes_admin := NEW.role IS DISTINCT FROM OLD.role
      AND (NEW.role::text = 'ADMIN' OR OLD.role::text = 'ADMIN');
  END IF;

  IF changes_admin THEN
    SELECT relowner INTO STRICT profile_owner
    FROM pg_class WHERE oid = 'public.profiles'::regclass;
    IF NOT pg_has_role(current_user, profile_owner, 'USAGE') THEN
      RAISE EXCEPTION 'ADMIN can only be assigned or removed by the database owner via SQL'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER profiles_guard_admin_role_assignment
BEFORE INSERT OR UPDATE OF role ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.guard_admin_role_assignment();

UPDATE public.erp_sync_unlock_sessions
SET revoked_at = now()
WHERE revoked_at IS NULL;
