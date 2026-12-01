import { getNativeApi } from "./nativeApi";

export type AuditLogRow = {
  id: string;
  table_name: string;
  action: string;
  record_id: string | null;
  user_id: string | null;
  user_name: string | null;
  old_data: Record<string, unknown> | null;
  new_data: Record<string, unknown> | null;
  created_at: string;
};

export const fetchAuditLogs = (action: string, table: string) => {
  const query = new URLSearchParams({ action, table });
  return getNativeApi<{ rows: AuditLogRow[] }>(`/api/audit-logs?${query.toString()}`);
};
