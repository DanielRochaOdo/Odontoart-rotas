import { hasSupervisorAccess } from "../types/roles";
import type { AgendaFilters, AgendaRow } from "../types/agenda";
import type { SortingState } from "@tanstack/react-table";
import { normalizeText } from "./textNormalize";
import { fetchProfiles } from "./routesApi";
import { getNativeApi, postNativeApi } from "./nativeApi";
import {
  buildCategoriaRawMap,
  CATEGORIA_FILTER_SEM_CATEGORIA,
  CATEGORIA_OPTIONS,
} from "./categorias";

const normalizeOption = (value: string) =>
  value.trim().replace(/\s+/g, " ").toUpperCase();

const CATEGORIA_SEM_CATEGORIA_NORMALIZED = normalizeOption(CATEGORIA_FILTER_SEM_CATEGORIA);

const SITUACAO_OPTIONS = ["Ativo", "Suspenso/Inadimplente", "Cancelado"] as const;
const AGENDA_ID_FILTER_CHUNK_SIZE = 100;

const chunkArray = <T,>(values: readonly T[], chunkSize: number) => {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += chunkSize) {
    chunks.push(values.slice(index, index + chunkSize));
  }
  return chunks;
};

const buildSituacaoRawMap = () => {
  const rawMap = new Map<string, string[]>();
  rawMap.set(normalizeOption("Ativo"), ["Ativo", "ATIVO"]);
  rawMap.set(normalizeOption("Suspenso/Inadimplente"), [
    "Suspenso/Inadimplente",
    "Suspenso/Inadimlente",
    "SUSPENSO/INADIMPLENTE",
    "SUSPENSO/INADIMLENTE",
  ]);
  rawMap.set(normalizeOption("Cancelado"), ["Cancelado", "CANCELADO", "Cancelado1", "CANCELADO1"]);
  return rawMap;
};

const expandSituacaoValues = (values: string[]) => {
  const rawMap = buildSituacaoRawMap();
  const normalized = values.map((value) => normalizeOption(value)).filter(Boolean);
  const expanded = normalized.flatMap((value) => rawMap.get(value) ?? [value]);
  return Array.from(new Set(expanded)).filter(Boolean);
};

const normalizeMatchKey = (value: string) =>
  normalizeText(normalizeOption(value), { letterCase: "upper" });

const extractPerfilVisitaOptions = (value: string) => {
  const match = normalizeMatchKey(value);
  if (!match) return [] as string[];

  const tags = new Set<string>();
  if (match.includes("ALMOCO")) tags.add("ALMOCO");
  if (match.includes("JANTAR")) tags.add("JANTAR");
  if (match.includes("HORARIO COMERCIAL")) tags.add("HORARIO COMERCIAL");
  if (match.includes("HORARIO CUSTOMIZADO")) tags.add("HORARIO CUSTOMIZADO");
  if (/\b\d{1,2}:\d{2}\b/.test(match)) tags.add("HORARIO CUSTOMIZADO");
  if (tags.size === 0) tags.add(normalizeOption(value));
  return Array.from(tags);
};

const dedupeAgendaRows = <T extends Partial<AgendaRow>>(rows: T[]) => {
  const byId = new Map<string, T>();
  for (const row of rows) {
    if (!row.id) continue;
    if (!byId.has(row.id)) {
      byId.set(row.id, row);
    }
  }
  return Array.from(byId.values());
};

const mapAgendaColumnToClientes = (column: string) => {
  if (column === "cod_1") return "codigo";
  if (column === "obs_contrato_1") return "obs_comercial";
  return column;
};

type LatestVisitDateBounds = {
  from: string | null;
  to: string | null;
  invert: boolean;
  active: boolean;
};

const resolveLastVisitDateBounds = (filters: AgendaFilters): LatestVisitDateBounds => {
  const { month, year, from, to, invert } = filters.dateRanges.data_da_ultima_visita;
  const hasMonthYear = Boolean(month || year);

  if (!hasMonthYear) {
    const parseDate = (value: string | undefined, field: string) => {
      const trimmed = value?.trim();
      if (!trimmed) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        throw new Error(`Data inválida no filtro "${field}": ${trimmed}`);
      }
      const parsed = new Date(`${trimmed}T00:00:00.000Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
        throw new Error(`Data inválida no filtro "${field}": ${trimmed}`);
      }
      return trimmed;
    };
    const fromDate = parseDate(from, "de");
    const toDate = parseDate(to, "até");
    if (fromDate && toDate && fromDate > toDate) {
      throw new Error("O início do período da última visita deve ser anterior ou igual ao fim.");
    }
    return {
      from: fromDate,
      to: toDate,
      invert: Boolean(invert),
      active: Boolean(fromDate || toDate),
    };
  }

  const fallbackYear = year?.trim() || (month ? String(new Date().getFullYear()) : undefined);
  if (!fallbackYear || !/^\d{4}$/.test(fallbackYear)) {
    throw new Error(`Ano inválido no filtro da última visita: ${year ?? ""}`);
  }

  const numericYear = Number(fallbackYear);
  if (numericYear < 1000 || numericYear > 9999) {
    throw new Error(`Ano fora do intervalo no filtro da última visita: ${fallbackYear}`);
  }

  if (month) {
    if (!/^\d{1,2}$/.test(month.trim())) {
      throw new Error(`Mês inválido no filtro da última visita: ${month}`);
    }
    const numericMonth = Number(month);
    if (numericMonth < 1 || numericMonth > 12) {
      throw new Error(`Mês fora do intervalo no filtro da última visita: ${month}`);
    }
    const monthText = String(numericMonth).padStart(2, "0");
    const endDate = new Date(Date.UTC(numericYear, numericMonth, 0));
    return {
      from: `${fallbackYear}-${monthText}-01`,
      to: endDate.toISOString().slice(0, 10),
      invert: Boolean(invert),
      active: true,
    };
  }

  return {
    from: `${fallbackYear}-01-01`,
    to: `${fallbackYear}-12-31`,
    invert: Boolean(invert),
    active: true,
  };
};

type OptionsCacheEntry = {
  options: string[];
  rawMap: Map<string, string[]>;
};

const optionsCache = new Map<string, OptionsCacheEntry>();
const CLIENTES_FILTER_COLUMN_MAP: Record<string, string> = {
  supervisor: "supervisor",
  vendedor: "vendedor",
  cod_1: "codigo",
  empresa_nome: "empresa",
  grupo: "grupo",
  perfil_visita: "perfil_visita",
  bairro: "bairro",
  cidade: "cidade",
  uf: "uf",
  situacao: "situacao",
  categoria: "categoria",
};

const CLIENTES_DYNAMIC_FILTER_KEYS = Object.keys(CLIENTES_FILTER_COLUMN_MAP).filter(
  (key) => key !== "situacao" && key !== "categoria" && key !== "supervisor",
);
const CLIENTES_DYNAMIC_FILTER_COLUMNS = Array.from(
  new Set(
    CLIENTES_DYNAMIC_FILTER_KEYS.map((key) =>
      mapAgendaColumnToClientes(CLIENTES_FILTER_COLUMN_MAP[key] ?? key),
    ),
  ),
);
const CLIENTES_DYNAMIC_FILTER_PAIRS = CLIENTES_DYNAMIC_FILTER_KEYS.map((key) => ({
  key,
  column: mapAgendaColumnToClientes(CLIENTES_FILTER_COLUMN_MAP[key] ?? key),
}));

let clientesOptionsBuildPromise: Promise<void> | null = null;

const fetchDistinctColumnValues = async (columns: string[]) => {
  const response = await postNativeApi<{ data: Record<string, string[]> }>(
    "/api/agenda/companies/filter-options",
    { columns },
  );
  for (const column of columns) {
    if (!Array.isArray(response.data[column])) {
      throw new Error(`A API nativa não retornou opções válidas para a coluna ${column}.`);
    }
  }
  return response.data;
};

const expandFilterValues = (key: string, values: string[]) => {
  const entry = optionsCache.get(key);
  if (!entry) {
    return values;
  }

  const expanded = values.flatMap((value) => entry.rawMap.get(value) ?? value);
  return Array.from(new Set(expanded)).filter(Boolean);
};

export type AgendaFetchResult = {
  data: AgendaRow[];
  count: number | null;
};

export type AgendaPageAndCountResult = AgendaFetchResult & {
  countError: string | null;
};

export type AgendaSearchFilters = {
  companyName?: string;
  companyCode?: string;
  companyAddress?: string;
};

export type AgendaScheduledVisit = {
  id: string;
  cliente_id: string | null;
  visit_date: string;
  assigned_to_user_id: string | null;
  assigned_to_name: string | null;
  perfil_visita: string | null;
  instructions: string | null;
  completed_at: string | null;
  route_id: string | null;
  visit_type?: string | null;
  supervisor_reason?: string | null;
};

export type AgendaVisitVendor = {
  cliente_id: string | null;
  visit_date: string;
  assigned_to_user_id: string | null;
  assigned_to_name: string | null;
  completed_at: string | null;
  completed_vidas: number | null;
  no_visit_reason: string | null;
  no_visit_observation: string | null;
  route_id: string | null;
  visit_type?: string | null;
  supervisor_reason?: string | null;
};

const normalizeAgendaLiteRows = (rows: AgendaRow[]) =>
  rows.map((row) => ({
    ...row,
    instructions: row.instructions ?? null,
    obs_contrato_1: row.obs_contrato_1 ?? null,
  }));

type AgendaVisitReadData = {
  scheduled: AgendaScheduledVisit[];
  history: AgendaVisitVendor[];
};

export const fetchAgendaVisitData = async (empresaIds: string[]): Promise<AgendaVisitReadData> => {
  const result: AgendaVisitReadData = { scheduled: [], history: [] };
  for (const chunk of chunkArray(empresaIds, AGENDA_ID_FILTER_CHUNK_SIZE)) {
    const query = new URLSearchParams({ empresaIds: chunk.join(","), view: "records" });
    const response = await getNativeApi<AgendaVisitReadData>(`/api/agenda/visit-data?${query.toString()}`);
    result.scheduled.push(...response.scheduled);
    result.history.push(...response.history);
  }
  return result;
};

export const fetchAgendaUpcomingRouteCompanyIds = async (empresaIds: string[]): Promise<string[]> => {
  const upcomingIds = new Set<string>();
  for (const chunk of chunkArray(empresaIds, AGENDA_ID_FILTER_CHUNK_SIZE)) {
    const query = new URLSearchParams({ empresaIds: chunk.join(","), view: "upcoming" });
    const response = await getNativeApi<{ data: string[] }>(`/api/agenda/visit-data?${query.toString()}`);
    response.data.forEach((id) => upcomingIds.add(id));
  }
  return [...upcomingIds];
};

const buildAgendaRpcFilters = (filters: AgendaFilters): Record<string, unknown> => {
  const global = filters.global.replace(/%/g, "").trim();
  const columns: Record<string, string[]> = {};

  (Object.keys(filters.columns) as Array<keyof AgendaFilters["columns"]>).forEach((key) => {
    if (key === "supervisor" || key === "supervisor_flag") return;
    if (key === "endereco") return;
    const values = filters.columns[key] ?? [];
    const cleaned = values.map((value) => normalizeOption(value)).filter(Boolean);
    if (cleaned.length === 0) return;
    const expanded =
      key === "situacao" ? expandSituacaoValues(cleaned) : expandFilterValues(key, cleaned);
    const finalValues = (expanded.length ? expanded : cleaned).filter(Boolean);
    if (finalValues.length) {
      columns[key] = Array.from(new Set(finalValues));
    }
  });

  const dateRange = filters.dateRanges.data_da_ultima_visita;
  const datePayload: Record<string, unknown> = {};
  if (dateRange.from?.trim()) datePayload.from = dateRange.from.trim();
  if (dateRange.to?.trim()) datePayload.to = dateRange.to.trim();
  if (dateRange.month?.trim()) datePayload.month = dateRange.month.trim();
  if (dateRange.year?.trim()) datePayload.year = dateRange.year.trim();
  const hasDateRangeBounds = Object.keys(datePayload).length > 0;
  if (hasDateRangeBounds) {
    // Backend RPC currently interprets invert=true as "inside range".
    // UI semantics: invert=true means "outside range". So we invert here.
    datePayload.invert = !Boolean(dateRange.invert);
  }

  const vidasRange = filters.ranges?.vidas_ultima_visita ?? {};
  const vidasPayload: Record<string, string> = {};
  if (vidasRange.from?.trim()) vidasPayload.from = vidasRange.from.trim();
  if (vidasRange.to?.trim()) vidasPayload.to = vidasRange.to.trim();

  const normalized: Record<string, unknown> = {};
  if (global) normalized.global = global;
  if (Object.keys(columns).length) normalized.columns = columns;
  if (hasDateRangeBounds) {
    normalized.dateRanges = { data_da_ultima_visita: datePayload };
  }
  if (Object.keys(vidasPayload).length) {
    normalized.ranges = { vidas_ultima_visita: vidasPayload };
  }

  return normalized;
};

export const fetchAgendaPageAndCount = async (
  pageIndex: number,
  pageSize: number,
  _sorting: SortingState,
  filters: AgendaFilters,
  search?: AgendaSearchFilters,
): Promise<AgendaPageAndCountResult> => {
  const bounds = resolveLastVisitDateBounds(filters);
  const normalizedSearch = {
    companyName: search?.companyName?.replace(/%/g, "").replace(/,/g, " ").trim() ?? "",
    companyCode: search?.companyCode?.replace(/%/g, "").trim() ?? "",
    companyAddress: search?.companyAddress?.replace(/%/g, "").trim() ?? "",
  };
  const filtersWithoutServerSideSpecials: AgendaFilters = {
    ...filters,
    columns: { ...filters.columns, supervisor: [] },
    dateRanges: { ...filters.dateRanges, data_da_ultima_visita: {} },
  };
  const response = await postNativeApi<{ data: AgendaRow[]; total: number }>(
    "/api/agenda/companies/page",
    {
      pageIndex,
      pageSize,
      filters: buildAgendaRpcFilters(filtersWithoutServerSideSpecials),
      companyName: normalizedSearch.companyName || undefined,
      companyCode: normalizedSearch.companyCode || undefined,
      companyAddress: normalizedSearch.companyAddress || undefined,
      supervisorNames: Array.from(
        new Set((filters.columns.supervisor ?? []).map(normalizeOption).filter(Boolean)),
      ),
      supervisorFlagValues: filters.columns.supervisor_flag ?? [],
      latestVisitBounds: bounds,
    },
  );
  return {
    data: normalizeAgendaLiteRows(dedupeAgendaRows(response.data)),
    count: response.total,
    countError: null,
  };
};

export const fetchDistinctOptions = async (filterKey: string, _columns: string[]) => {
  const cached = optionsCache.get(filterKey);
  if (cached) {
    return cached.options;
  }

  if (filterKey === "supervisor") {
    const { supervisor } = await fetchDistinctColumnValues(["supervisor"]);
    const options = Array.from(
      new Set(
        supervisor
          .map((displayName) => normalizeOption(displayName))
          .filter(Boolean),
      ),
    ).sort((a, b) => a.localeCompare(b));
    optionsCache.set(filterKey, { options, rawMap: new Map() });
    return options;
  }

  if (filterKey === "situacao") {
    const options = [...SITUACAO_OPTIONS];
    optionsCache.set(filterKey, { options, rawMap: buildSituacaoRawMap() });
    return options;
  }

  if (filterKey === "categoria") {
    const options = [...CATEGORIA_OPTIONS, CATEGORIA_FILTER_SEM_CATEGORIA];
    optionsCache.set(filterKey, { options, rawMap: buildCategoriaRawMap() });
    return options;
  }

  const ensureClientesOptionsCache = async () => {
    const hasMissing = CLIENTES_DYNAMIC_FILTER_KEYS.some((key) => !optionsCache.has(key));
    if (!hasMissing) return;

    if (!clientesOptionsBuildPromise) {
      clientesOptionsBuildPromise = (async () => {
        const normalizedMaps = new Map<string, Map<string, Set<string>>>();
        CLIENTES_DYNAMIC_FILTER_KEYS.forEach((key) => {
          normalizedMaps.set(key, new Map());
        });

        const columnValues = await fetchDistinctColumnValues(CLIENTES_DYNAMIC_FILTER_COLUMNS);

        CLIENTES_DYNAMIC_FILTER_PAIRS.forEach(({ key, column }) => {
          (columnValues[column] ?? []).forEach((rawValue) => {
            const rawText = String(rawValue).trim();
            if (!rawText) return;

            const values =
              key === "perfil_visita" ? extractPerfilVisitaOptions(rawText) : [normalizeOption(rawText)];
            const targetMap = normalizedMaps.get(key);
            if (!targetMap) return;

            values.forEach((value) => {
              if (!value) return;
              if (!targetMap.has(value)) targetMap.set(value, new Set());
              targetMap.get(value)?.add(rawText);
            });
          });
        });

        CLIENTES_DYNAMIC_FILTER_KEYS.forEach((key) => {
          const normalizedMap = normalizedMaps.get(key) ?? new Map<string, Set<string>>();
          const options = Array.from(normalizedMap.keys()).sort((a, b) => a.localeCompare(b));
          const rawMap = new Map<string, string[]>();
          normalizedMap.forEach((set, option) => {
            rawMap.set(option, Array.from(set));
          });
          optionsCache.set(key, { options, rawMap });
        });
      })().finally(() => {
        clientesOptionsBuildPromise = null;
      });
    }

    await clientesOptionsBuildPromise;
  };

  await ensureClientesOptionsCache();
  const hydrated = optionsCache.get(filterKey);
  if (hydrated) {
    return hydrated.options;
  }
  throw new Error(`Não há configuração de opções para o filtro da Agenda "${filterKey}".`);
};

type AgendaPerfilRow = {
  id: string;
  perfil_visita: string | null;
  instructions: string | null;
  cod_1: string | null;
  empresa: string | null;
  nome_fantasia: string | null;
  situacao: string | null;
};

export const fetchAgendaForGeneration = async (ids: string[]) => {
  if (ids.length === 0) {
    throw new Error("Nenhuma empresa foi selecionada para a prévia da Agenda.");
  }

  const result = await postNativeApi<{ data: AgendaPerfilRow[] }>(
    "/api/agenda/empresas/preview",
    { empresa_ids: ids },
  );
  return result.data;
};

export const fetchVendedores = async () => {
  const profiles = await fetchProfiles();
  return profiles.filter((profile) => profile.role === "VENDEDOR");
};

export const fetchSupervisores = async () => {
  const profiles = await fetchProfiles();
  return profiles.filter((profile) => hasSupervisorAccess(profile.role));
};

