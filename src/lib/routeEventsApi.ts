import { deleteNativeApi, getNativeApi, postNativeApi } from "./nativeApi";

export type RouteEventType = "TREINAMENTO" | "REUNIAO";

export type RouteEventRow = {
  id: string;
  event_date: string;
  event_type: RouteEventType;
  event_time: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: string;
};

const fetchRouteEvents = async (query: URLSearchParams) => {
  const result = await getNativeApi<{ data: RouteEventRow[] }>(`/api/route-events?${query.toString()}`);
  return result.data;
};

export const fetchRouteEventsByYear = (year: number) => {
  if (!Number.isInteger(year) || year < 1 || year > 9999) {
    throw new Error(`Invalid route event year: ${year}`);
  }
  const from = `${String(year).padStart(4, "0")}-01-01`;
  const to = `${String(year).padStart(4, "0")}-12-31`;
  return fetchRouteEvents(new URLSearchParams({ from, to }));
};

export const fetchRouteEventsByDate = (dateKey: string) =>
  fetchRouteEvents(new URLSearchParams({ date: dateKey }));

export const createRouteEvent = (payload: {
  event_date: string;
  event_type: RouteEventType;
  event_time?: string | null;
  notes?: string | null;
}) => {
  return postNativeApi<RouteEventRow>("/api/route-events", payload);
};

export const deleteRouteEvent = (id: string) =>
  deleteNativeApi(`/api/route-events/${encodeURIComponent(id)}`);
