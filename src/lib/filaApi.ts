import { getNativeApi, postNativeApi, putNativeApi } from "./nativeApi";

export type FilaState =
  | "PENDING_WAIT"
  | "RELEASE_PENDING"
  | "READY_AUTO"
  | "RELEASED_MANUAL"
  | "BLOCKED_MANUAL";

export type FilaEventType =
  | "NEW_COMPANY_WAITING"
  | "COUNTDOWN_30"
  | "COUNTDOWN_15"
  | "COUNTDOWN_7"
  | "COUNTDOWN_1"
  | "RULE_CHANGED"
  | "RELEASED_MANUAL"
  | "BLOCKED_MANUAL";

export type FilaSettingsRow = {
  id: boolean;
  feature_start_at: string;
  default_waiting_days: number;
  reminder_days: number[];
  created_at: string;
  updated_at: string;
};

export type FilaControlRow = {
  empresa_id: string;
  codigo: string | null;
  empresa: string | null;
  cnpj: string | null;
  data_contrato: string;
  waiting_days_snapshot: number;
  eligible_at: string;
  state: FilaState;
  effective_state: FilaState;
  manual_block_until: string | null;
  manual_reason: string | null;
  manual_override_by: string | null;
  manual_override_name?: string | null;
  manual_override_at: string | null;
  created_at: string;
  updated_at: string;
  days_remaining: number;
};

export type FilaPendingNotificationRow = {
  event_id: string;
  empresa_id: string;
  codigo: string | null;
  empresa: string | null;
  event_type: FilaEventType;
  payload: Record<string, unknown>;
  created_by: string | null;
  created_at: string;
};

export type FilaRoutingBlockLists = {
  blockedEmpresaIds: string[];
};

type ApiResult<T> = { data: T };

export const fetchFilaSettings = async () =>
  (await getNativeApi<ApiResult<FilaSettingsRow>>("/api/fila/settings")).data;

export const updateFilaSettings = async (payload: {
  default_waiting_days: number;
  reminder_days: number[];
}) => (await putNativeApi<ApiResult<FilaSettingsRow>>("/api/fila/settings", payload)).data;

export const fetchFilaControls = async (params?: {
  state?: FilaState | "";
  search?: string;
  searchMode?: "codigo" | "empresa";
}) => {
  const query = new URLSearchParams();
  if (params?.state) query.set("state", params.state);
  if (params?.search?.trim()) query.set("search", params.search.trim());
  if (params?.searchMode) query.set("searchMode", params.searchMode);
  const suffix = query.size ? `?${query.toString()}` : "";
  return (await getNativeApi<ApiResult<FilaControlRow[]>>(`/api/fila/controls${suffix}`)).data;
};

export const applyFilaAction = async (payload: {
  empresa_id: string;
  action: "RELEASE_NOW" | "SET_WAITING_DAYS" | "BLOCK_DAYS" | "UNBLOCK";
  waiting_days?: number | null;
  block_days?: number | null;
  reason?: string | null;
}) => (await postNativeApi<ApiResult<FilaControlRow>>("/api/fila/actions", payload)).data;

export const reconcileFilaEmpresaByCodigo = (codigo: string) =>
  postNativeApi<{ found: boolean; changed: boolean; reason?: string }>("/api/fila/reconcile", { codigo });

export const generateFilaCountdownEvents = async () => {
  const result = await postNativeApi<{ inserted: number }>("/api/fila/countdowns", {});
  return result.inserted;
};

export const fetchFilaPendingNotifications = async (limit = 10) =>
  (await getNativeApi<ApiResult<FilaPendingNotificationRow[]>>(`/api/fila/notifications?limit=${encodeURIComponent(limit)}`)).data;

export const acknowledgeFilaNotification = async (eventId: string) => {
  await postNativeApi<void>(`/api/fila/notifications/${encodeURIComponent(eventId)}/acknowledge`, {});
};

export const fetchFilaRoutingBlockLists = async () => {
  const { data } = await getNativeApi<ApiResult<Array<{ empresa_id: string }>>>("/api/fila/routing-blocks");
  return { blockedEmpresaIds: data.map((row) => row.empresa_id) } satisfies FilaRoutingBlockLists;
};
