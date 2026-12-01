CREATE OR REPLACE FUNCTION public.refresh_empresas_dedupe_key()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.dedupe_key := lower(coalesce(NEW.codigo, '')) || '|' ||
                      lower(coalesce(NEW.empresa, '')) || '|' ||
                      lower(coalesce(NEW.nome_fantasia, '')) || '|' ||
                      lower(coalesce(NEW.obs, ''));
    RETURN NEW;
END;
$$;

CREATE TRIGGER empresas_refresh_dedupe_key
BEFORE UPDATE OF codigo, empresa, nome_fantasia, obs ON public.empresas
FOR EACH ROW
WHEN (
    OLD.codigo IS DISTINCT FROM NEW.codigo OR
    OLD.empresa IS DISTINCT FROM NEW.empresa OR
    OLD.nome_fantasia IS DISTINCT FROM NEW.nome_fantasia OR
    OLD.obs IS DISTINCT FROM NEW.obs
)
EXECUTE FUNCTION public.refresh_empresas_dedupe_key();
