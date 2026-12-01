CREATE TABLE visit_change_state (
    visit_month date PRIMARY KEY,
    revision bigint NOT NULL CHECK (revision >= 0)
);

CREATE FUNCTION record_visit_month_changes(changed_dates date[])
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
    INSERT INTO public.visit_change_state (visit_month, revision)
    SELECT DISTINCT date_trunc('month', changed_date)::date, 1
    FROM unnest(changed_dates) AS dates(changed_date)
    WHERE changed_date IS NOT NULL
    ON CONFLICT (visit_month) DO UPDATE
    SET revision = public.visit_change_state.revision + 1
$function$;

CREATE FUNCTION record_visit_insert_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
    PERFORM public.record_visit_month_changes(ARRAY(SELECT visit_date FROM new_rows));
    RETURN NULL;
END;
$function$;

CREATE FUNCTION record_visit_update_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
    PERFORM public.record_visit_month_changes(ARRAY(
        SELECT visit_date FROM old_rows
        UNION
        SELECT visit_date FROM new_rows
    ));
    RETURN NULL;
END;
$function$;

CREATE FUNCTION record_visit_delete_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
    PERFORM public.record_visit_month_changes(ARRAY(SELECT visit_date FROM old_rows));
    RETURN NULL;
END;
$function$;

CREATE TRIGGER visits_change_revision_insert
AFTER INSERT ON visits
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION record_visit_insert_changes();

CREATE TRIGGER visits_change_revision_update
AFTER UPDATE ON visits
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION record_visit_update_changes();

CREATE TRIGGER visits_change_revision_delete
AFTER DELETE ON visits
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION record_visit_delete_changes();

REVOKE ALL ON TABLE visit_change_state FROM PUBLIC;
REVOKE ALL ON FUNCTION record_visit_month_changes(date[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_visit_insert_changes() FROM PUBLIC;
REVOKE ALL ON FUNCTION record_visit_update_changes() FROM PUBLIC;
REVOKE ALL ON FUNCTION record_visit_delete_changes() FROM PUBLIC;
