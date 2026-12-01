import type { PoolClient } from "pg";
import type { AuthenticatedAccount } from "./routes/auth.js";

export type AuditTableName =
  | "routes"
  | "route_stops"
  | "route_events"
  | "visits"
  | "visit_supervisors"
  | "empresas"
  | "visit_supervisor_register"
  | "route_actions"
  | "route_action_completions"
  | "vendor_next_route_releases"
  | "aceite_digital"
  | "system_news"
  | "profiles"
  | "app_users";

export type AuditAction = "INSERT" | "UPDATE" | "DELETE";

export const writeAudit = async (
  client: PoolClient,
  account: AuthenticatedAccount,
  tableName: AuditTableName,
  action: AuditAction,
  recordId: string | null,
  oldData: unknown,
  newData: unknown,
) => {
  await client.query(
    `INSERT INTO public.audit_logs
       (table_name, action, record_id, user_id, user_name, old_data, new_data)
     VALUES ($1, $2, $3, $4::uuid, $5, $6::jsonb, $7::jsonb)`,
    [tableName, action, recordId, account.id, account.display_name, oldData, newData],
  );
};
