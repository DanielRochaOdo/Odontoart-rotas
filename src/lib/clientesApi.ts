import { deleteNativeApi, getNativeApi, patchNativeApi, postNativeApi } from "./nativeApi";
import type { ClienteHistoryRow, ClienteRow } from "../types/clientes";
import { normalizePerfilVisitaValue } from "./perfilVisita";
const DEFAULT_SITUACAO = "Ativo";
const MAX_CLIENTES_PAGE_SIZE = 100;

export type ClienteListRow = Pick<
  ClienteRow,
  "id" | "codigo" | "empresa" | "pessoa" | "contato" | "grupo" | "perfil_visita" | "situacao" | "cep" | "cidade" | "uf" | "created_at"
>;

const clampPageSize = (value: number) => {
  if (!Number.isFinite(value)) return 50;
  const normalized = Math.floor(value);
  if (normalized < 1) return 1;
  if (normalized > MAX_CLIENTES_PAGE_SIZE) return MAX_CLIENTES_PAGE_SIZE;
  return normalized;
};

const sanitizeSearchTerm = (value: string | null | undefined) =>
  (value ?? "").replace(/%/g, "").trim();

export const fetchClientesPage = async (params: {
  page: number;
  pageSize?: number;
  search?: string;
  searchMode?: "codigo" | "empresa" | "geral";
  situacao?: "" | "Ativo" | "Suspenso/Inadimplente" | "Cancelado";
}) => {
  const page = Number.isFinite(params.page) && params.page > 0 ? Math.floor(params.page) : 1;
  const pageSize = clampPageSize(params.pageSize ?? 50);
  const searchTerm = sanitizeSearchTerm(params.search);
  const query = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
    search: searchTerm,
    searchMode: params.searchMode ?? "codigo",
    ...(params.situacao ? { situacao: params.situacao } : {}),
  });
  const result = await getNativeApi<{ data: ClienteListRow[] }>(`/api/empresas?${query.toString()}`);
  return result.data;
};

export const fetchClientesCount = async (params: {
  search?: string;
  searchMode?: "codigo" | "empresa" | "geral";
  situacao?: "" | "Ativo" | "Suspenso/Inadimplente" | "Cancelado";
}) => {
  const searchTerm = sanitizeSearchTerm(params.search);
  const query = new URLSearchParams({
    page: "1",
    pageSize: "1",
    search: searchTerm,
    searchMode: params.searchMode ?? "codigo",
    ...(params.situacao ? { situacao: params.situacao } : {}),
  });
  const result = await getNativeApi<{ total: number }>(`/api/empresas?${query.toString()}`);
  return result.total;
};

export const fetchClienteById = async (id: string) => {
  const result = await getNativeApi<{ data: ClienteRow }>(`/api/empresas/${encodeURIComponent(id)}`);
  return result.data;
};

export const fetchClientesByCodigoExact = async (codigo: string) => {
  const normalized = codigo.trim();
  if (!normalized) return [] as ClienteRow[];

  const query = new URLSearchParams({ by: "codigo", value: normalized, limit: "500" });
  const result = await getNativeApi<{ data: ClienteRow[] }>(`/api/empresas/search?${query.toString()}`);
  return result.data;
};

export const fetchClientesByCnpjExact = async (cnpj: string) => {
  const normalized = cnpj.trim();
  if (!normalized) return [] as ClienteRow[];
  const query = new URLSearchParams({ by: "cnpj", value: normalized, limit: "500" });
  const result = await getNativeApi<{ data: ClienteRow[] }>(`/api/empresas/search?${query.toString()}`);
  return result.data;
};

export const fetchClientesByEnderecoExact = async (params: {
  endereco: string;
  excludeId?: string | null;
  limit?: number;
}) => {
  const normalized = params.endereco.replace(/[%*]/g, "").trim();
  if (!normalized) return [] as ClienteRow[];
  const limit =
    Number.isFinite(params.limit) && (params.limit ?? 0) > 0
      ? Math.min(Math.floor(params.limit ?? 0), 500)
      : 200;

  const query = new URLSearchParams({ by: "endereco", value: normalized, limit: String(limit) });
  if (params.excludeId) query.set("excludeId", params.excludeId);
  const result = await getNativeApi<{ data: ClienteRow[] }>(`/api/empresas/search?${query.toString()}`);
  return result.data;
};

export const createCliente = async (payload: {
  codigo?: string | null;
  corte?: number | null;
  venc?: number | null;
  valor?: number | null;
  reajuste_pct?: number | null;
  competencia?: string | null;
  vidas_qtde?: number | null;
  data_da_ultima_visita?: string | null;
  cep?: string | null;
  cnpj?: string | null;
  empresa?: string | null;
  pessoa?: string | null;
  contato?: string | null;
  grupo?: string | null;
  obs_comercial?: string | null;
  obs?: string | null;
  regra_visita_observacao?: string | null;
  nome_fantasia?: string | null;
  complemento?: string | null;
  perfil_visita?: string | null;
  situacao?: string | null;
  categoria?: string | null;
  endereco?: string | null;
  bairro?: string | null;
  cidade?: string | null;
  uf?: string | null;
}) => {
  const result = await postNativeApi<{
    data: ClienteRow;
    queue_registration: {
      registered: boolean;
      reason: string;
    };
  }>("/api/empresas", {
    ...payload,
    perfil_visita: normalizePerfilVisitaValue(payload.perfil_visita ?? null),
    situacao: payload.situacao ?? DEFAULT_SITUACAO,
  });
  return { ...result.data, queue_registration: result.queue_registration };
};

export const updateCliente = async (id: string, payload: Partial<ClienteRow>) => {
  const updatePayload: Record<string, unknown> = {};
  const setIfDefined = <K extends keyof ClienteRow>(key: K, column: string = key) => {
    const value = payload[key];
    if (value !== undefined) {
      updatePayload[column] = value;
    }
  };

  setIfDefined("codigo");
  setIfDefined("corte");
  setIfDefined("venc");
  setIfDefined("valor");
  setIfDefined("reajuste_pct");
  setIfDefined("competencia");
  setIfDefined("vidas_qtde");
  setIfDefined("data_da_ultima_visita");
  setIfDefined("cep");
  setIfDefined("cnpj");
  setIfDefined("empresa");
  setIfDefined("pessoa");
  setIfDefined("contato");
  setIfDefined("grupo");
  setIfDefined("obs_comercial");
  setIfDefined("obs");
  setIfDefined("regra_visita_observacao");
  setIfDefined("nome_fantasia");
  setIfDefined("complemento");
  if (payload.perfil_visita !== undefined) {
    updatePayload.perfil_visita = normalizePerfilVisitaValue(payload.perfil_visita);
  }
  setIfDefined("situacao");
  setIfDefined("categoria");
  setIfDefined("endereco");
  setIfDefined("bairro");
  setIfDefined("cidade");
  setIfDefined("uf");

  if (Object.keys(updatePayload).length === 0) {
    return fetchClienteById(id);
  }

  const result = await patchNativeApi<{ data: ClienteRow }>(
    `/api/empresas/${encodeURIComponent(id)}/record`,
    updatePayload,
  );
  return result.data;
};

export const archiveCliente = async (id: string, confirmationPassword?: string) => {
  await deleteNativeApi(`/api/empresas/${encodeURIComponent(id)}`, {
    ...(confirmationPassword === undefined ? {} : { confirmation_password: confirmationPassword }),
  });
};

export type ClienteQueueRegistration = {
  empresa_id: string;
  registered: boolean;
  reason: string;
};

export const upsertClientes = async (
  payloads: Array<{
    codigo?: string | null;
    corte?: number | null;
    venc?: number | null;
    data_da_ultima_visita?: string | null;
    valor?: number | null;
    cep?: string | null;
    cnpj?: string | null;
    empresa?: string | null;
    pessoa?: string | null;
    contato?: string | null;
    grupo?: string | null;
    obs_comercial?: string | null;
    obs?: string | null;
    regra_visita_observacao?: string | null;
    nome_fantasia?: string | null;
    complemento?: string | null;
    perfil_visita?: string | null;
    situacao?: string | null;
    categoria?: string | null;
    endereco?: string | null;
    bairro?: string | null;
    cidade?: string | null;
    uf?: string | null;
    vidas_qtde?: number | null;
  }>,
) => {
  if (payloads.length === 0) return [];
  const normalized = payloads.map((payload) => ({
    codigo: payload.codigo ?? null,
    corte: payload.corte ?? null,
    venc: payload.venc ?? null,
    data_da_ultima_visita: payload.data_da_ultima_visita ?? null,
    valor: payload.valor ?? null,
    vidas_qtde: payload.vidas_qtde ?? null,
    cep: payload.cep ?? null,
    cnpj: payload.cnpj ?? null,
    empresa: payload.empresa ?? null,
    pessoa: payload.pessoa ?? null,
    contato: payload.contato ?? null,
    grupo: payload.grupo ?? null,
    obs_comercial: payload.obs_comercial ?? null,
    obs: payload.obs ?? null,
    regra_visita_observacao: payload.regra_visita_observacao ?? null,
    nome_fantasia: payload.nome_fantasia ?? null,
    complemento: payload.complemento ?? null,
    perfil_visita: normalizePerfilVisitaValue(payload.perfil_visita ?? null),
    situacao: payload.situacao ?? DEFAULT_SITUACAO,
    categoria: payload.categoria ?? null,
    endereco: payload.endereco ?? null,
    bairro: payload.bairro ?? null,
    cidade: payload.cidade ?? null,
    uf: payload.uf ?? null,
  }));
  const result = await postNativeApi<{
    data: ClienteRow[];
    queue_registration: ClienteQueueRegistration[];
    ignored_duplicates: number;
  }>("/api/empresas/import", { data: normalized });
  const queueByEmpresaId = new Map(result.queue_registration.map((registration) => [registration.empresa_id, registration]));
  return result.data.map((cliente) => ({
    ...cliente,
    queue_registration: queueByEmpresaId.get(cliente.id),
  }));
};

export const fetchClienteHistory = async (cliente: Pick<ClienteRow, "id">) => {
  const result = await getNativeApi<{ history: ClienteHistoryRow[] }>(
    `/api/empresas/${encodeURIComponent(cliente.id)}/history`,
  );
  return result.history;
};


