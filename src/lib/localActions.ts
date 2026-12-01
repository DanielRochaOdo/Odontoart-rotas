import { deleteNativeApi, getNativeApi, postNativeApi } from "./nativeApi";

export type LocalAction = {
  id: string;
  startDate: string;
  endDate: string;
  notes: string;
  active: boolean;
  createdAt: string;
};

export type LocalActionCompletion = {
  id: string;
  actionId: string;
  routeDate: string;
  vendorUserId: string;
  vendorName: string;
  companyName?: string | null;
  completed: boolean;
  reason: string | null;
  completedAt: string;
};

let actionsCache: LocalAction[] = [];
let completionsCache: LocalActionCompletion[] = [];
const ACTIONS_CHANGED_EVENT = "odontoart-route-actions-changed";

const notify = () => {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(ACTIONS_CHANGED_EVENT));
};

const mapAction = (row: Record<string, unknown>): LocalAction => ({
  id: String(row.id),
  startDate: String(row.start_date),
  endDate: String(row.end_date),
  notes: String(row.notes ?? ""),
  active: Boolean(row.active),
  createdAt: String(row.created_at),
});

const mapCompletion = (row: Record<string, unknown>): LocalActionCompletion => ({
  id: String(row.id),
  actionId: String(row.action_id),
  routeDate: String(row.route_date),
  vendorUserId: String(row.vendor_user_id),
  vendorName: String(row.vendor_name ?? ""),
  companyName: row.company_name ? String(row.company_name) : null,
  completed: Boolean(row.completed),
  reason: row.reason ? String(row.reason) : null,
  completedAt: String(row.completed_at),
});

export const getLocalActions = () => actionsCache;
export const getLocalActionCompletions = () => completionsCache;

export const refreshLocalActions = async () => {
  const result = await getNativeApi<{ data: Record<string, unknown>[] }>("/api/route-actions");
  actionsCache = result.data.map(mapAction);
  notify();
  return actionsCache;
};

export const refreshLocalActionCompletions = async () => {
  const result = await getNativeApi<{ data: Record<string, unknown>[] }>("/api/route-actions/completions");
  completionsCache = result.data.map(mapCompletion);
  notify();
  return completionsCache;
};

export const saveLocalAction = async (payload: Pick<LocalAction, "startDate" | "endDate" | "notes">) => {
  const result = await postNativeApi<{ data: Record<string, unknown> }>("/api/route-actions", {
    start_date: payload.startDate,
    end_date: payload.endDate,
    notes: payload.notes,
  });
  const action = mapAction(result.data);
  actionsCache = [...actionsCache, action];
  notify();
  return action;
};

export const deleteLocalAction = async (id: string) => {
  await deleteNativeApi(`/api/route-actions/${encodeURIComponent(id)}`);
  actionsCache = actionsCache.filter((action) => action.id !== id);
  completionsCache = completionsCache.filter((completion) => completion.actionId !== id);
  notify();
};

export const getActiveLocalActionsForDate = (date: string) =>
  actionsCache.filter((action) => action.active && action.startDate <= date && action.endDate >= date);

export const getLocalActionCompletion = (actionId: string, routeDate: string, vendorUserId: string) =>
  completionsCache.find(
    (completion) => completion.actionId === actionId && completion.routeDate === routeDate && completion.vendorUserId === vendorUserId,
  ) ?? null;

export const saveLocalActionCompletion = async (payload: Omit<LocalActionCompletion, "id" | "completedAt">) => {
  const result = await postNativeApi<{ data: Record<string, unknown> }>("/api/route-actions/completions", {
    action_id: payload.actionId,
    route_date: payload.routeDate,
    vendor_name: payload.vendorName || null,
    company_name: payload.companyName || null,
    completed: payload.completed,
    reason: payload.reason || null,
  });
  const completion = mapCompletion(result.data);
  completionsCache = [
    ...completionsCache.filter((item) => !(item.actionId === completion.actionId && item.routeDate === completion.routeDate && item.vendorUserId === completion.vendorUserId)),
    completion,
  ];
  notify();
  return completion;
};

export const subscribeLocalActions = (listener: () => void) => {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(ACTIONS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(ACTIONS_CHANGED_EVENT, listener);
};
