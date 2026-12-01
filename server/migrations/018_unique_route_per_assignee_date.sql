-- Keep one route per assigned user and date. Duplicate empty routes are
-- consolidated while preserving visit references and recording each change.
DO $migration$
DECLARE
  routes_with_stops text;
BEGIN
  LOCK TABLE public.routes IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE public.route_stops IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE public.visits IN SHARE ROW EXCLUSIVE MODE;

  WITH ranked_routes AS (
    SELECT r.id,
           row_number() OVER (
             PARTITION BY r.assigned_to_user_id, r.date
             ORDER BY r.created_at, r.id
           ) AS position
    FROM public.routes r
    WHERE r.assigned_to_user_id IS NOT NULL
      AND r.date IS NOT NULL
  ), duplicate_routes AS (
    SELECT id
    FROM ranked_routes
    WHERE position > 1
  )
  SELECT string_agg(format('%s (%s stops)', duplicates.id, stop_counts.total), ', ' ORDER BY duplicates.id)
    INTO routes_with_stops
  FROM duplicate_routes duplicates
  CROSS JOIN LATERAL (
    SELECT count(*) AS total
    FROM public.route_stops stops
    WHERE stops.route_id = duplicates.id
  ) stop_counts
  WHERE stop_counts.total > 0;

  IF routes_with_stops IS NOT NULL THEN
    RAISE EXCEPTION
      'Cannot consolidate duplicate routes because duplicate routes have stops: %. Review these routes and consolidate them explicitly before retrying migration 018.',
      routes_with_stops;
  END IF;
END;
$migration$;

WITH ranked_routes AS (
  SELECT r.id,
         first_value(r.id) OVER (
           PARTITION BY r.assigned_to_user_id, r.date
           ORDER BY r.created_at, r.id
         ) AS keeper_id,
         row_number() OVER (
           PARTITION BY r.assigned_to_user_id, r.date
           ORDER BY r.created_at, r.id
         ) AS position
  FROM public.routes r
  WHERE r.assigned_to_user_id IS NOT NULL
    AND r.date IS NOT NULL
), duplicate_routes AS (
  SELECT id, keeper_id
  FROM ranked_routes
  WHERE position > 1
), previous_visits AS MATERIALIZED (
  SELECT v.id, to_jsonb(v) AS old_data
  FROM public.visits v
  JOIN duplicate_routes duplicates ON duplicates.id = v.route_id
  FOR UPDATE OF v
), updated_visits AS (
  UPDATE public.visits v
  SET route_id = duplicates.keeper_id,
      updated_at = now()
  FROM duplicate_routes duplicates
  WHERE v.route_id = duplicates.id
  RETURNING v.id, to_jsonb(v) AS new_data
)
INSERT INTO public.audit_logs
  (table_name, action, record_id, user_id, user_name, old_data, new_data)
SELECT 'visits', 'UPDATE', updated.id::text, NULL,
       'migration:018_unique_route_per_assignee_date', previous.old_data, updated.new_data
FROM previous_visits previous
JOIN updated_visits updated ON updated.id = previous.id;

WITH ranked_routes AS (
  SELECT r.id,
         row_number() OVER (
           PARTITION BY r.assigned_to_user_id, r.date
           ORDER BY r.created_at, r.id
         ) AS position
  FROM public.routes r
  WHERE r.assigned_to_user_id IS NOT NULL
    AND r.date IS NOT NULL
), duplicate_routes AS (
  SELECT id
  FROM ranked_routes
  WHERE position > 1
), deleted_routes AS (
  DELETE FROM public.routes r
  USING duplicate_routes duplicates
  WHERE r.id = duplicates.id
  RETURNING r.id, to_jsonb(r) AS old_data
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
