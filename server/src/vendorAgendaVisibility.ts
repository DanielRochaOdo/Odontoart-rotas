import type { PoolClient } from "pg";
import type { AuthenticatedAccount } from "./routes/auth.js";

export type VendorAgendaVisibility = {
  max_visible_date: string;
  pending_route_date: string | null;
  pending_acceptance_date: string | null;
  pending_action_date: string | null;
  release_limit_date: string;
  block_message: string | null;
};

type VisibilityRow = {
  max_visible_date: string;
  today: string;
  local_time: string;
  release_limit_date: string;
  pending_route_date: string | null;
  pending_acceptance_date: string | null;
  pending_action_date: string | null;
  block_message: string | null;
};

const formatDate = (value: string) => value.split("-").reverse().join("/");

export const getVendorAgendaVisibility = async (
  database: Pick<PoolClient, "query">,
  account: AuthenticatedAccount,
): Promise<VendorAgendaVisibility> => {
  if (account.role !== "VENDEDOR") {
    throw new Error(`Vendor agenda visibility requested for non-vendor account ${account.id}`);
  }

  const result = await database.query<VisibilityRow>(
    `
      WITH clock AS (
        SELECT timezone('America/Fortaleza', now()) AS local_now,
               timezone('America/Fortaleza', now())::date AS today
      ), base AS (
        SELECT c.today,
               c.local_now,
               (c.today + CASE WHEN c.local_now::time >= time '19:00' THEN 1 ELSE 0 END)::date AS release_limit_date,
               (
                 SELECT min(v.visit_date)
                 FROM public.visits v
                 WHERE v.visit_date <= c.today
                   AND coalesce(v.visit_type, 'VENDEDOR') = 'VENDEDOR'
                   AND (v.assigned_to_user_id = $1::uuid OR v.assigned_to_name = $2::text)
                   AND v.completed_at IS NULL
               ) AS pending_route_date,
               (
                 SELECT min(required.visit_date)
                 FROM (
                   SELECT v.visit_date
                   FROM public.visits v
                   WHERE v.visit_date <= c.today
                     AND coalesce(v.visit_type, 'VENDEDOR') = 'VENDEDOR'
                     AND (v.assigned_to_user_id = $1::uuid OR v.assigned_to_name = $2::text)
                   GROUP BY v.visit_date
                 ) required
                 WHERE NOT EXISTS (
                   SELECT 1
                   FROM public.aceite_digital a
                   WHERE a.vendor_user_id = $1::uuid
                     AND a.entry_date = required.visit_date
                 )
               ) AS pending_acceptance_date
        FROM clock c
      ), limits AS (
        SELECT base.*,
               least(base.pending_route_date, base.pending_acceptance_date) AS block_date,
               least(
                 coalesce(least(base.pending_route_date, base.pending_acceptance_date), base.release_limit_date),
                 base.release_limit_date
               ) AS base_max_visible_date
        FROM base
      ), pending_action AS (
        SELECT min(v.visit_date) AS route_date
        FROM limits l
        JOIN public.route_actions action
          ON action.active = true
         AND action.start_date <= l.today
         AND action.start_date <= l.base_max_visible_date - 1
        JOIN public.visits v
          ON v.visit_date >= action.start_date
         AND v.visit_date <= least(action.end_date, l.today, l.base_max_visible_date - 1)
         AND coalesce(v.visit_type, 'VENDEDOR') = 'VENDEDOR'
         AND (v.assigned_to_user_id = $1::uuid OR v.assigned_to_name = $2::text)
        WHERE NOT EXISTS (
          SELECT 1
          FROM public.route_action_completions completion
          WHERE completion.action_id = action.id
            AND completion.route_date = v.visit_date
            AND completion.vendor_user_id = $1::uuid
        )
      )
      SELECT least(l.base_max_visible_date, coalesce(action.route_date, l.base_max_visible_date))::text AS max_visible_date,
             l.today::text AS today,
             to_char(l.local_now, 'HH24:MI:SS') AS local_time,
             l.release_limit_date::text AS release_limit_date,
             l.pending_route_date::text AS pending_route_date,
             l.pending_acceptance_date::text AS pending_acceptance_date,
             action.route_date::text AS pending_action_date,
             CASE
               WHEN action.route_date < l.base_max_visible_date THEN format(
                 'Conclua as ações da rota de %s para liberar as próximas rotas.',
                 to_char(action.route_date, 'DD/MM/YYYY')
               )
               WHEN l.block_date IS NOT NULL AND l.block_date <= l.release_limit_date THEN
                 CASE
                   WHEN l.pending_route_date IS NOT NULL
                     AND (l.pending_acceptance_date IS NULL OR l.pending_route_date <= l.pending_acceptance_date)
                   THEN format(
                     'Conclua todas as visitas da rota de %s para liberar as próximas rotas.',
                     to_char(l.pending_route_date, 'DD/MM/YYYY')
                   )
                   ELSE format(
                     'Registre o Aceite Digital da rota de %s para liberar as próximas rotas.',
                     to_char(l.pending_acceptance_date, 'DD/MM/YYYY')
                   )
                 END
               WHEN l.local_now::time < time '19:00' THEN format(
                 'A rota de %s será liberada a partir das 19:00 de %s.',
                 to_char(l.today + 1, 'DD/MM/YYYY'),
                 to_char(l.today, 'DD/MM/YYYY')
               )
               ELSE NULL
             END AS block_message
      FROM limits l
      CROSS JOIN pending_action action
    `,
    [account.id, account.display_name],
  );

  const row = result.rows[0];
  if (!row) throw new Error(`Vendor agenda visibility query returned no row for account ${account.id}`);

  return {
    max_visible_date: row.max_visible_date,
    pending_route_date: row.pending_route_date,
    pending_acceptance_date: row.pending_acceptance_date,
    pending_action_date: row.pending_action_date,
    release_limit_date: row.release_limit_date,
    block_message: row.block_message,
  };
};
