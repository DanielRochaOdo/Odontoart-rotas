import { getNativeApi, postNativeApi } from "./nativeApi";

export type VisitLite = {
  id: string;
  cliente_id: string | null;
  visit_date: string | null;
  perfil_visita?: string | null;
  completed_at: string | null;
  no_visit_reason: string | null;
  assigned_to_user_id: string | null;
  assigned_to_name: string | null;
  completed_vidas: number | null;
  no_visit_observation?: string | null;
  visit_type?: string | null;
  supervisor_reason?: string | null;
  register_mode?: string | null;
};
export type HistoricalLives = Pick<VisitLite, "visit_date" | "assigned_to_user_id" | "assigned_to_name" | "completed_vidas">;
export type AceiteLite = { entry_date: string | null; vendor_user_id: string | null; vendor_name?: string | null; vidas: number | null };
export type ClienteLite = {
  id: string;
  codigo?: string | null;
  empresa?: string | null;
  cidade: string | null;
  bairro: string | null;
  situacao: string | null;
  vendedor: string | null;
  categoria: string | null;
  grupo: string | null;
};
export type ProfileLite = {
  id?: string | null;
  user_id: string | null;
  display_name: string | null;
  role?: string | null;
  supervisor_id?: string | null;
};
export type ClienteCoverage = {
  data_da_ultima_visita: string | null;
  situacao: string | null;
  bairro: string | null;
  cidade: string | null;
  uf: string | null;
  vendedor: string | null;
};
export type DashboardScope = { userId: string; role: string };
export type DashboardCompanyName = { id: string; empresa: string | null; nome_fantasia: string | null; situacao: string | null };

export const fetchDashboardVisits = async (parameters: {
  from: string;
  toExclusive?: string;
  vendorUserId?: string;
  visitType?: "VENDEDOR" | "SUPERVISOR_RELACIONAMENTO";
  pendingOnly?: boolean;
  limit?: number;
  order?: "asc" | "desc";
}) => {
  const query = new URLSearchParams({ from: parameters.from });
  if (parameters.toExclusive) query.set("toExclusive", parameters.toExclusive);
  if (parameters.vendorUserId) query.set("vendorUserId", parameters.vendorUserId);
  if (parameters.visitType) query.set("visitType", parameters.visitType);
  if (parameters.pendingOnly !== undefined) query.set("pendingOnly", String(parameters.pendingOnly));
  if (parameters.limit !== undefined) query.set("limit", String(parameters.limit));
  if (parameters.order) query.set("order", parameters.order);
  const response = await getNativeApi<{ data: VisitLite[] }>(`/api/dashboard/visits?${query.toString()}`);
  if (!Array.isArray(response.data)) throw new Error("Native dashboard visits endpoint returned invalid data");
  return response.data;
};

export const fetchDashboardCompaniesByIds = async (companyIds: string[]) => {
  if (new Set(companyIds).size !== companyIds.length) {
    throw new Error("Dashboard company lookup received duplicate IDs");
  }
  if (companyIds.length === 0) return new Map<string, DashboardCompanyName>();
  const companies = new Map<string, DashboardCompanyName>();
  for (let offset = 0; offset < companyIds.length; offset += 500) {
    const batch = companyIds.slice(offset, offset + 500);
    const result = await postNativeApi<{
      data: DashboardCompanyName[];
      missingIds: string[];
    }>("/api/dashboard/companies/lookup", { companyIds: batch });
    if (!Array.isArray(result.data) || !Array.isArray(result.missingIds)) {
      throw new Error("Native dashboard company lookup returned an invalid response");
    }
    const found = new Set<string>();
    for (const company of result.data) {
      if (!batch.includes(company.id) || found.has(company.id)) {
        throw new Error(`Native dashboard company lookup returned an unexpected or duplicate ID: ${company.id}`);
      }
      found.add(company.id);
      companies.set(company.id, company);
    }
    for (const missingId of result.missingIds) {
      if (!batch.includes(missingId) || found.has(missingId)) {
        throw new Error(`Native dashboard company lookup returned an invalid missing ID: ${missingId}`);
      }
      found.add(missingId);
    }
    if (found.size !== batch.length) {
      throw new Error("Native dashboard company lookup did not account for every requested ID");
    }
  }
  return companies;
};

const fetchList = async <T,>(path: string, parameters: Record<string, string> = {}) => {
  const query = new URLSearchParams(parameters).toString();
  const response = await getNativeApi<{ data: T[] }>(query ? `${path}?${query}` : path);
  if (!Array.isArray(response.data)) throw new Error(`Native dashboard API returned invalid data for ${path}`);
  return response.data;
};

export function createDashboardLoader() {
  const profiles = (_scope: DashboardScope) => fetchList<ProfileLite>("/api/dashboard/profiles");
  return {
    coverageClients: (scope: DashboardScope, vendorName: string | null) => {
      if (scope.role === "VENDEDOR" && !vendorName) {
        throw new Error("Perfil de vendedor sem nome de exibição. Faça login novamente.");
      }
      return fetchList<ClienteCoverage>("/api/dashboard/coverage-companies");
    },
    visits: (_scope: DashboardScope, from: string, toExclusive: string) =>
      fetchDashboardVisits({ from, toExclusive }),
    aceites: (_scope: DashboardScope, from: string, toExclusive: string) =>
      fetchList<AceiteLite>("/api/dashboard/aceites", { from, toExclusive }),
    clientes: (_scope: DashboardScope) => fetchList<ClienteLite>("/api/dashboard/empresas"),
    profiles,
    vendors: async (scope: DashboardScope, supervisorId: string | null = null) => {
      const rows = await profiles(scope);
      const vendors = rows.filter((row) => row.role === "VENDEDOR" && (!supervisorId || row.supervisor_id === supervisorId));
      return vendors.map((row) => {
        if (!row.user_id) throw new Error("Native dashboard profile is missing user_id for a vendor");
        return { user_id: row.user_id, display_name: row.display_name };
      }).sort((left, right) => (left.display_name ?? "").localeCompare(right.display_name ?? "", "pt-BR"));
    },
    historicalLives: (_scope: DashboardScope) => fetchList<HistoricalLives>("/api/dashboard/historical-lives"),
  };
}
