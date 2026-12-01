CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;

CREATE FUNCTION public.normalize_upper(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT NULLIF(
    upper(
      regexp_replace(
        public.unaccent(trim(input)),
        '\s+',
        ' ',
        'g'
      )
    ),
    ''
  );
$function$;

CREATE FUNCTION public.normalize_routes_text()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.name = public.normalize_upper(NEW.name);
  RETURN NEW;
END;
$function$;

CREATE TRIGGER normalize_routes_text
BEFORE INSERT OR UPDATE ON public.routes
FOR EACH ROW EXECUTE FUNCTION public.normalize_routes_text();

CREATE FUNCTION public.normalize_route_stops_text()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.notes = public.normalize_upper(NEW.notes);
  RETURN NEW;
END;
$function$;

CREATE TRIGGER normalize_route_stops_text
BEFORE INSERT OR UPDATE ON public.route_stops
FOR EACH ROW EXECUTE FUNCTION public.normalize_route_stops_text();
