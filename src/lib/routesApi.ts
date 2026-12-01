import { deleteNativeApi, getNativeApi, postNativeApi } from "./nativeApi";
import type { Route, RouteStop } from "../types/routes";
import { parseDateKey } from "./supervisorVisits";

export type EmpresaLookupRow = {
  id: string;
  codigo: string | null;
  empresa: string | null;
  nome_fantasia: string | null;
  vendedor: string | null;
  supervisor: string | null;
  situacao: string | null;
  categoria: string | null;
  perfil_visita: string | null;
  instructions: string | null;
  data_da_ultima_visita: string | null;
  visit_completed_vidas: number | null;
  grupo: string | null;
  obs_comercial: string | null;
  regra_visita_observacao: string | null;
  endereco: string | null;
  complemento: string | null;
  bairro: string | null;
  cidade: string | null;
  uf: string | null;
  latitude: number | null;
  longitude: number | null;
};

export type SupervisorLatestVisitInfo = {
  visitDate: string;
  completedVidas: number | null;
  supervisorUserId: string | null;
  supervisorName: string | null;
  supervisorReason: string | null;
};

export type SupervisorLatestVisitByEmpresa = Record<string, SupervisorLatestVisitInfo>;

export const fetchRoutes = async () => {
  const result = await getNativeApi<{ data: Route[] }>("/api/routes");
  return result.data;
};

export const createRoute = async (payload: {
  name: string;
  date?: string;
  assigned_to_user_id?: string | null;
  created_by?: string | null;
}) => {
  return postNativeApi<Route>("/api/routes", {
    name: payload.name,
    date: payload.date ?? null,
    assigned_to_user_id: payload.assigned_to_user_id ?? null,
  });
};

export const deleteRoute = async (routeId: string) => {
  await deleteNativeApi(`/api/routes/${encodeURIComponent(routeId)}`);
};

export const fetchRouteStops = async (routeId: string) => {
  const result = await getNativeApi<{ data: RouteStop[] }>(`/api/routes/${encodeURIComponent(routeId)}/stops`);
  return result.data;
};

export const createRouteStop = async (payload: {
  route_id: string;
  cliente_id?: string | null;
  stop_order?: number | null;
  notes?: string | null;
}) => {
  return postNativeApi<RouteStop>("/api/route-stops", {
    route_id: payload.route_id,
    empresa_id: payload.cliente_id ?? null,
    stop_order: payload.stop_order ?? null,
    notes: payload.notes ?? null,
  });
};

export const deleteRouteStop = async (stopId: string) => {
  await deleteNativeApi(`/api/route-stops/${encodeURIComponent(stopId)}`);
};

export const fetchRouteOptions = (search: string) => {
  const query = new URLSearchParams({ page: "1", pageSize: "50", search });
  return getNativeApi<{
    data: EmpresaLookupRow[];
    total: number;
    page: number;
    pageSize: number;
  }>(`/api/empresas/route-options?${query.toString()}`);
};

export const fetchSupervisorLatestVisitByEmpresa = async (
  empresaIds: string[],
  options?: { supervisorUserId?: string | null },
): Promise<SupervisorLatestVisitByEmpresa> => {
  const uniqueEmpresaIds = Array.from(new Set(empresaIds.filter(Boolean)));
  if (!uniqueEmpresaIds.length) return {};

  const supervisorUserId = options?.supervisorUserId?.trim() || null;
  const chunkSize = 500;
  const latestByEmpresa: SupervisorLatestVisitByEmpresa = {};

  for (let index = 0; index < uniqueEmpresaIds.length; index += chunkSize) {
    const chunk = uniqueEmpresaIds.slice(index, index + chunkSize);
    const response = await postNativeApi<{
      data: Array<{
        empresa_id: string;
        visit_date: string;
        completed_vidas: number | null;
        assigned_to_user_id: string | null;
        assigned_to_name: string | null;
        supervisor_reason: string | null;
      }>;
    }>("/api/agenda/supervisor-visit-data", {
      empresa_ids: chunk,
      supervisor_user_id: supervisorUserId,
    });

    response.data.forEach((row) => {
      const visitDate = parseDateKey(row.visit_date);
      if (!visitDate) {
        throw new Error(`A API retornou uma data inválida para a visita de supervisão da empresa ${row.empresa_id}.`);
      }
      latestByEmpresa[row.empresa_id] = {
        visitDate,
        completedVidas: row.completed_vidas,
        supervisorUserId: row.assigned_to_user_id,
        supervisorName: row.assigned_to_name,
        supervisorReason: row.supervisor_reason,
      };
    });
  }

  return latestByEmpresa;
};

export const fetchProfiles = async () => {
  const result = await getNativeApi<{
    data: {
      id: string;
      user_id: string;
      display_name: string | null;
      role: string;
      supervisor_id: string | null;
    }[];
  }>("/api/profiles/lookups");
  return result.data;
};

