CREATE FUNCTION public.normalize_perfil_visita_text(raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT NULLIF(
    (
      SELECT string_agg(item, ', ' ORDER BY ord)
      FROM (
        SELECT item, min(ord) AS ord
        FROM (
          SELECT
            NULLIF(
              trim(regexp_replace(public.normalize_upper(split_item), '\s+', ' ', 'g')),
              ''
            ) AS item,
            ord
          FROM regexp_split_to_table(
            replace(coalesce(raw, ''), chr(8226), ','),
            '\s*[,;|]\s*'
          ) WITH ORDINALITY AS split_item(split_item, ord)
        ) normalized
        WHERE item IS NOT NULL
        GROUP BY item
      ) deduplicated
    ),
    ''
  );
$function$;

CREATE FUNCTION public.sanitize_visit_perfil()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.perfil_visita := public.normalize_perfil_visita_text(NEW.perfil_visita);
  IF NEW.perfil_visita_opcoes IS NOT NULL THEN
    NEW.perfil_visita_opcoes := public.normalize_perfil_visita_text(NEW.perfil_visita_opcoes);
    IF NEW.perfil_visita_opcoes = NEW.perfil_visita THEN
      NEW.perfil_visita_opcoes := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER sanitize_visits_perfil
BEFORE INSERT OR UPDATE OF perfil_visita, perfil_visita_opcoes ON public.visits
FOR EACH ROW EXECUTE FUNCTION public.sanitize_visit_perfil();

CREATE FUNCTION public.sanitize_empresa_perfil()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.perfil_visita := public.normalize_perfil_visita_text(NEW.perfil_visita);
  RETURN NEW;
END;
$function$;

CREATE TRIGGER sanitize_empresas_perfil
BEFORE INSERT OR UPDATE OF perfil_visita ON public.empresas
FOR EACH ROW EXECUTE FUNCTION public.sanitize_empresa_perfil();
