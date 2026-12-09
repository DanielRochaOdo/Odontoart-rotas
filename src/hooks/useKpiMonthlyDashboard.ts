import { useEffect, useMemo, useState } from "react";
import { fetchKpiMonthlyDashboard, type KpiMonthlyDashboard, type KpiSyncRun } from "../lib/kpiApi";

export function useKpiMonthlyDashboard(competence: string, enabled: boolean, syncRun: KpiSyncRun | null) {
  const request = useMemo(() => ({
    competence, enabled, runId: syncRun?.id, status: syncRun?.status, finishedAt: syncRun?.finished_at,
  }), [competence, enabled, syncRun?.id, syncRun?.status, syncRun?.finished_at]);
  const [response, setResponse] = useState<{
    request: typeof request; data: KpiMonthlyDashboard | null; error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!request.enabled || !request.competence) return;
    let cancelled = false;
    void fetchKpiMonthlyDashboard(request.competence)
      .then(data => { if (!cancelled) setResponse({ request, data, error: null }); })
      .catch(cause => { if (!cancelled) setResponse({ request, data: null, error: cause instanceof Error ? cause.message : String(cause) }); });
    return () => { cancelled = true; };
  }, [request]);

  const current = response?.request === request ? response : null;
  return { data: current?.data ?? null, loading: enabled && Boolean(competence) && !current, error: current?.error ?? null };
}
