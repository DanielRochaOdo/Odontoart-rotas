import { getNativeApi, postNativeApi } from "./nativeApi";
import { z } from "zod";
import { KPI_STATUS_SERIES } from "./kpiStatus";

const kpiCodeHistoryMonthSchema = z.object({
  competencia: z.iso.date(),
  categoria: z.enum(KPI_STATUS_SERIES.map(status => status.category)).nullable(),
  entradas: z.number().int().nonnegative().nullable(),
  saidas: z.number().int().nonnegative().nullable(),
  saldo: z.number().int().nullable(),
  period_start_date: z.iso.date().nullable(),
  period_end_date: z.iso.date().nullable(),
  consultado_em: z.string().nullable(),
  parcial: z.boolean().nullable(),
});

export type KpiCodeHistoryMonth = z.infer<typeof kpiCodeHistoryMonthSchema>;

export const fetchKpiCodeHistory = async (codigo: string) => {
  const response = await getNativeApi<{ data: unknown }>(`/api/kpi/codes/${encodeURIComponent(codigo)}/history`);
  const parsed = z.array(kpiCodeHistoryMonthSchema).length(12).safeParse(response.data);
  if (!parsed.success) throw new Error(`Histórico inválido para o código ${codigo}: ${parsed.error.message}`);
  return parsed.data;
};

export type KpiSyncRun = {
  id: string;
  status: "running" | "success" | "failed";
  total_codes: number;
  processed_codes: number;
  remaining_codes: number;
  changed_codes: number;
  failed_codes: number;
  started_at: string;
  finished_at: string | null;
  source: string;
  current_code: string | null;
  current_stage: string | null;
  current_code_started_at: string | null;
  current_attempt: number | null;
  last_progress_at: string | null;
  period_start_date: string;
  period_end_date: string;
  error_message: string | null;
};

export type KpiMovementRecord = {
  id: string;
  sync_run_id: string;
  codigo: string;
  empresa: string | null;
  competencia: string;
  entradas: number;
  saidas: number;
  saldo: number;
  categoria: string;
  consultado_em: string;
  created_at: string;
};

export type KpiMonthlyMovementRecord = {
  codigo: string;
  empresa: string | null;
  competencia: string;
  entradas: number;
  saidas: number;
  saldo: number;
  categoria: string;
  period_start_date: string | null;
  period_end_date: string | null;
  consultado_em: string;
};

export type KpiMonthSummary = {
  competencia: string;
  codigos: number;
  entradas: number | null;
  saidas: number | null;
  so_perda: number | null;
  queda: number | null;
  crescimento: number | null;
  so_ganho: number | null;
  neutro: number | null;
  parcial: boolean;
  total_vidas: number | null;
  vidas_lidas_em: string | null;
};

export type KpiMonthlyDashboard = {
  rows: KpiMonthlyMovementRecord[];
  months: KpiMonthSummary[];
};

export const fetchKpiMonthlyDashboard = async (competence: string) =>
  (await getNativeApi<{ data: KpiMonthlyDashboard }>(`/api/kpi/monthly-dashboard?${new URLSearchParams({ competence })}`)).data;

const PAGE_SIZE = 1_000;

export const fetchLatestKpiSyncRun = async () =>
  (await getNativeApi<{ data: KpiSyncRun | null }>("/api/kpi/sync-runs/latest")).data;

export const fetchKpiSyncRun = async (runId: string) =>
  (await getNativeApi<{ data: KpiSyncRun }>(`/api/kpi/sync-runs/${encodeURIComponent(runId)}`)).data;

export const fetchKpiMovementRowsByRunId = async (runId: string) => {
  const allRows: KpiMovementRecord[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const query = new URLSearchParams({ offset: String(offset), limit: String(PAGE_SIZE) });
    const { data } = await getNativeApi<{ data: KpiMovementRecord[] }>(
      `/api/kpi/sync-runs/${encodeURIComponent(runId)}/movement-rows?${query.toString()}`,
    );
    allRows.push(...data);
    if (data.length < PAGE_SIZE) return allRows;
  }
};

export const fetchKpiMonthlyMovements = async (competence: string) => {
  const allRows: KpiMonthlyMovementRecord[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const query = new URLSearchParams({ competence, offset: String(offset), limit: String(PAGE_SIZE) });
    const { data } = await getNativeApi<{ data: KpiMonthlyMovementRecord[] }>(
      `/api/kpi/monthly-movements?${query.toString()}`,
    );
    allRows.push(...data);
    if (data.length < PAGE_SIZE) return allRows;
  }
};

export const startKpiSync = async (periodStartDate: string, periodEndDate: string) =>
  (await postNativeApi<{ data: KpiSyncRun }>("/api/kpi/sync-runs", {
    period_start_date: periodStartDate,
    period_end_date: periodEndDate,
  })).data;

export const stopKpiSync = async (runId: string) =>
  (await postNativeApi<{ data: KpiSyncRun }>(`/api/kpi/sync-runs/${encodeURIComponent(runId)}/stop`)).data;
