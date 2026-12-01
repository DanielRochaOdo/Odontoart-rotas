import { getNativeApi } from "./nativeApi";

export type KpiImportDetail = {
  codigo: string;
  vidas_in: number;
  vidas_out: number;
  categoria: string;
  month_key: string;
  source_filename: string;
  import_created_at: string;
};

export const fetchKpiImportDetail = (codigo: string) => {
  const query = new URLSearchParams({ codigo });
  return getNativeApi<{ data: KpiImportDetail }>(`/api/agenda/kpi-import-values?${query.toString()}`);
};
