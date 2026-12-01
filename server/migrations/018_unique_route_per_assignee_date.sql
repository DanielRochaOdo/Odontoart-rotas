-- Keep one route per assigned user and date. The earliest route by
-- created_at/id is the keeper; source routes are concatenated in that order,
-- with stops ordered by stop_order/id. For repeated companies with matching
-- notes, keep the first stop and audit removed duplicates. Audit all changes.
LOCK TABLE public.routes IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.route_stops IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.visits IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE route_merge_map ON COMMIT DROP AS
WITH ranked_routes AS (
  SELECT r.id AS route_id,
         r.assigned_to_user_id,
         r.date,
         r.created_at,
         first_value(r.id) OVER (
           PARTITION BY r.assigned_to_user_id, r.date
           ORDER BY r.created_at NULLS LAST, r.id
         ) AS keeper_id,
         count(*) OVER (
           PARTITION BY r.assigned_to_user_id, r.date
         ) AS route_count
  FROM public.routes r
  WHERE r.assigned_to_user_id IS NOT NULL
    AND r.date IS NOT NULL
)
SELECT route_id, assigned_to_user_id, date, created_at, keeper_id
FROM ranked_routes
WHERE route_count > 1;

CREATE UNIQUE INDEX route_merge_map_route_id_idx ON route_merge_map (route_id);

DO $migration$
DECLARE
  conflicts text;
BEGIN
  SELECT string_agg(
           format('assignee %s, date %s, company %s', conflict.assigned_to_user_id, conflict.date, conflict.empresa_id),
           '; ' ORDER BY conflict.assigned_to_user_id, conflict.date, conflict.empresa_id
         )
    INTO conflicts
  FROM (
    SELECT mapping.assigned_to_user_id, mapping.date, stops.empresa_id
    FROM route_merge_map mapping
    JOIN public.route_stops stops ON stops.route_id = mapping.route_id
    WHERE stops.empresa_id IS NOT NULL
    GROUP BY mapping.assigned_to_user_id, mapping.date, stops.empresa_id
    HAVING count(*) > 1
       AND count(DISTINCT jsonb_build_array(stops.notes)) > 1
    ORDER BY mapping.assigned_to_user_id, mapping.date, stops.empresa_id
    LIMIT 50
  ) conflict;

  IF conflicts IS NOT NULL THEN
    RAISE EXCEPTION
      'Cannot consolidate duplicate route stops with different notes. Resolve these company assignments before retrying migration 018: %',
      conflicts;
  END IF;
END;
$migration$;

CREATE TEMP TABLE route_stop_merge_candidates ON COMMIT DROP AS
SELECT stops.id AS stop_id,
       stops.route_id AS previous_route_id,
       stops.stop_order AS previous_stop_order,
       mapping.keeper_id,
       mapping.created_at AS route_created_at,
       stops.empresa_id,
       row_number() OVER (
         PARTITION BY mapping.keeper_id,
                      stops.empresa_id,
                      CASE WHEN stops.empresa_id IS NULL THEN stops.id END
         ORDER BY mapping.created_at NULLS LAST,
                  mapping.route_id,
                  stops.stop_order NULLS LAST,
                  stops.id
       ) AS company_position
FROM public.route_stops stops
JOIN route_merge_map mapping ON mapping.route_id = stops.route_id;

CREATE UNIQUE INDEX route_stop_merge_candidates_stop_id_idx
  ON route_stop_merge_candidates (stop_id);

CREATE TEMP TABLE route_stop_merge_plan ON COMMIT DROP AS
WITH kept_stops AS (
  SELECT *
  FROM route_stop_merge_candidates
  WHERE company_position = 1
), ordered_kept_stops AS (
  SELECT stop_id,
         row_number() OVER (
           PARTITION BY keeper_id
           ORDER BY route_created_at NULLS LAST,
                    previous_route_id,
                    previous_stop_order NULLS LAST,
                    stop_id
         ) AS next_stop_order
  FROM kept_stops
)
SELECT candidates.stop_id,
       candidates.previous_route_id,
       candidates.previous_stop_order,
       candidates.keeper_id,
       candidates.company_position,
       ordered.next_stop_order::integer AS next_stop_order
FROM route_stop_merge_candidates candidates
LEFT JOIN ordered_kept_stops ordered ON ordered.stop_id = candidates.stop_id;

CREATE UNIQUE INDEX route_stop_merge_plan_stop_id_idx
  ON route_stop_merge_plan (stop_id);

WITH deleted_stops AS (
  DELETE FROM public.route_stops stops
  USING route_stop_merge_plan plan
  WHERE stops.id = plan.stop_id
    AND plan.company_position > 1
  RETURNING stops.id, to_jsonb(stops) AS old_data
)
INSERT INTO public.audit_logs
  (table_name, action, record_id, user_id, user_name, old_data, new_data)
SELECT 'route_stops', 'DELETE', deleted.id::text, NULL,
       'migration:018_unique_route_per_assignee_date', deleted.old_data, NULL
FROM deleted_stops deleted;

WITH previous_stops AS MATERIALIZED (
  SELECT stops.id,
         to_jsonb(stops) AS old_data,
         plan.keeper_id,
         plan.next_stop_order
  FROM public.route_stops stops
  JOIN route_stop_merge_plan plan ON plan.stop_id = stops.id
  WHERE plan.company_position = 1
    AND (stops.route_id IS DISTINCT FROM plan.keeper_id
         OR stops.stop_order IS DISTINCT FROM plan.next_stop_order)
  FOR UPDATE OF stops
), updated_stops AS (
  UPDATE public.route_stops stops
  SET route_id = previous.keeper_id,
      stop_order = previous.next_stop_order
  FROM previous_stops previous
  WHERE stops.id = previous.id
  RETURNING stops.id, to_jsonb(stops) AS new_data
)
INSERT INTO public.audit_logs
  (table_name, action, record_id, user_id, user_name, old_data, new_data)
SELECT 'route_stops', 'UPDATE', updated.id::text, NULL,
       'migration:018_unique_route_per_assignee_date', previous.old_data, updated.new_data
FROM previous_stops previous
JOIN updated_stops updated ON updated.id = previous.id;

WITH previous_visits AS MATERIALIZED (
  SELECT visits.id,
         to_jsonb(visits) AS old_data,
         mapping.keeper_id
  FROM public.visits visits
  JOIN route_merge_map mapping ON mapping.route_id = visits.route_id
  WHERE mapping.route_id <> mapping.keeper_id
  FOR UPDATE OF visits
), updated_visits AS (
  UPDATE public.visits visits
  SET route_id = previous.keeper_id,
      updated_at = now()
  FROM previous_visits previous
  WHERE visits.id = previous.id
  RETURNING visits.id, to_jsonb(visits) AS new_data
)
INSERT INTO public.audit_logs
  (table_name, action, record_id, user_id, user_name, old_data, new_data)
SELECT 'visits', 'UPDATE', updated.id::text, NULL,
       'migration:018_unique_route_per_assignee_date', previous.old_data, updated.new_data
FROM previous_visits previous
JOIN updated_visits updated ON updated.id = previous.id;

WITH deleted_routes AS (
  DELETE FROM public.routes routes
  USING route_merge_map mapping
  WHERE routes.id = mapping.route_id
    AND mapping.route_id <> mapping.keeper_id
  RETURNING routes.id, to_jsonb(routes) AS old_data
)
INSERT INTO public.audit_logs
  (table_name, action, record_id, user_id, user_name, old_data, new_data)
SELECT 'routes', 'DELETE', deleted.id::text, NULL,
       'migration:018_unique_route_per_assignee_date', deleted.old_data, NULL
FROM deleted_routes deleted;

CREATE UNIQUE INDEX routes_assignee_date_unique_idx
  ON public.routes (assigned_to_user_id, date)
  WHERE assigned_to_user_id IS NOT NULL
    AND date IS NOT NULL;
