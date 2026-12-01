import { deleteNativeApi, patchNativeApi, postNativeApi } from "./nativeApi";
import type { UserRole } from "../types/roles";

export type SystemNewsType = "MELHORIA" | "ATUALIZACAO" | "CORRECAO" | "MANUTENCAO" | "AVISO";
export type SystemNewsModule =
  | "Agenda"
  | "Rotas"
  | "Empresas"
  | "Visitas"
  | "KPI"
  | "Dashboard"
  | "Configuracoes"
  | "Aplicativo"
  | "Geral";

export type SystemNewsRow = {
  id: string;
  titulo: string;
  descricao: string;
  tipo: SystemNewsType;
  modulo: SystemNewsModule | string;
  roles_permitidos: UserRole[];
  data_publicacao: string;
  ativo: boolean;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
};

export type SystemNewsRowWithRead = SystemNewsRow & { isRead: boolean };

export type SystemNewsFilters = {
  from: string;
  to: string;
  modulo: string;
  tipo: string;
  ativo: string;
  search: string;
};

type SystemNewsPayload = Omit<SystemNewsRow, "id" | "created_at" | "updated_at" | "created_by" | "updated_by">;

export const SYSTEM_NEWS_PAGE_SIZE = 10;

export const fetchSystemNews = async ({ filters, page }: { filters: SystemNewsFilters; page: number }) =>
  postNativeApi<{ rows: SystemNewsRowWithRead[]; count: number }>("/api/system-news/page", { filters, page });

export const requestSystemNewsAdminAccess = async (password: string) =>
  postNativeApi<{ authorized: true }>("/api/system-news/admin-access", { password: password.trim() });

export const createSystemNews = async (payload: SystemNewsPayload) => {
  const result = await postNativeApi<{ data: SystemNewsRow }>("/api/system-news", payload);
  return result.data;
};

export const updateSystemNews = async (id: string, payload: Partial<SystemNewsPayload>) => {
  const result = await patchNativeApi<{ data: SystemNewsRow }>(`/api/system-news/${encodeURIComponent(id)}`, payload);
  return result.data;
};

export const deleteSystemNews = async (id: string) =>
  deleteNativeApi(`/api/system-news/${encodeURIComponent(id)}`);
