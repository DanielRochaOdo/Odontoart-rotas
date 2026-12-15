import { hasSupervisorAccess } from "../types/roles";
import { useEffect, useMemo, useState } from "react";
import "./kpi-glass-v2.css";
import { createPortal } from "react-dom";
import { useAuth } from "../context/AuthContext";
import { formatDateBr, formatDateTimeBr } from "../lib/dateFormat";
import KpiMonthlyCharts from "../components/KpiMonthlyCharts";
import KpiCodeHistory from "../components/KpiCodeHistory";
import { useKpiMonthlyDashboard } from "../hooks/useKpiMonthlyDashboard";
import {
  fetchLatestKpiSyncRun,
  startKpiSync,
  stopKpiSync as stopNativeKpiSync,
  type KpiSyncRun,
} from "../lib/kpiApi";

type KpiStatus = "so_perda" | "queda" | "crescimento" | "so_ganho" | "neutro";
const KPI_STATUS_LABELS: Record<KpiStatus, string> = {
  so_perda: "Só perda",
  queda: "Queda",
  crescimento: "Crescimento",
  so_ganho: "Só ganho",
  neutro: "Neutro",
};

type SyncRunBanner = KpiSyncRun | null;

type DonutSlice = {
  label: string;
  value: number;
  color: string;
};

type KpiCardDetailModalState = {
  title: string;
  metricLabel: string;
  rows: Array<{
    empresa: string;
    codigo: string;
    value: number;
  }>;
};

type KpiCardDetailModalViewState = {
  page: number;
  search: string;
};

const DONUT_SIZE = 160;
const DONUT_STROKE = 22;
const DONUT_RADIUS = (DONUT_SIZE - DONUT_STROKE) / 2;
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;
const chartYearFormatter = new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone: "America/Fortaleza" });

const toLocalIsoDate = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

const isIsoDate = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

const getDefaultKpiDateRange = () => {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  return { start: toLocalIsoDate(start), end: toLocalIsoDate(end) };
};

const normalizeCode = (value: unknown) =>
  String(value ?? "")
    .replace(/\.0+$/, "")
    .trim();

const resolveKpiStatus = (vendas: number, cancelamentos: number): KpiStatus => {
  if (vendas === 0 && cancelamentos === 0) return "neutro";
  if (vendas === 0 && cancelamentos > 0) return "so_perda";
  if (vendas > 0 && cancelamentos === 0) return "so_ganho";
  if (vendas > cancelamentos) return "crescimento";
  if (cancelamentos > vendas) return "queda";
  return "neutro";
};

const getKpiStageLabel = (stage: string) => {
  switch (stage) {
    case "queued":
      return "Aguardando início";
    case "queued_next_chunk":
      return "Preparando a próxima parte da consulta";
    default:
      return "Em andamento";
  }
};

const formatChartNumber = (value: number) =>
  new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 }).format(value);

const DonutChartCard = ({
  title,
  subtitle,
  data,
  emptyLabel,
}: {
  title: string;
  subtitle: string;
  data: DonutSlice[];
  emptyLabel: string;
}) => {
  const total = data.reduce((sum, item) => sum + item.value, 0);
  let progress = 0;

  return (
    <div className="rotas-kpi-v2-chart rounded-xl border border-sea/15 bg-white/90 p-4">
      <h4 className="text-sm font-semibold text-ink">{title}</h4>
      <p className="mt-1 text-[11px] text-ink/60">{subtitle}</p>
      <div className="mt-3 flex flex-wrap items-center gap-4">
        <div className="relative h-40 w-40">
          <svg viewBox={`0 0 ${DONUT_SIZE} ${DONUT_SIZE}`} className="h-40 w-40">
            <circle
              cx={DONUT_SIZE / 2}
              cy={DONUT_SIZE / 2}
              r={DONUT_RADIUS}
              fill="none"
              stroke="#e2e8f0"
              strokeWidth={DONUT_STROKE}
            />
            {total > 0
              ? data.map((item) => {
                  const fraction = item.value / total;
                  const segmentLength = fraction * DONUT_CIRCUMFERENCE;
                  const dashOffset = DONUT_CIRCUMFERENCE * (1 - progress);
                  progress += fraction;
                  return (
                    <circle
                      key={item.label}
                      cx={DONUT_SIZE / 2}
                      cy={DONUT_SIZE / 2}
                      r={DONUT_RADIUS}
                      fill="none"
                      stroke={item.color}
                      strokeWidth={DONUT_STROKE}
                      strokeLinecap="butt"
                      strokeDasharray={`${segmentLength} ${DONUT_CIRCUMFERENCE - segmentLength}`}
                      strokeDashoffset={dashOffset}
                      transform={`rotate(-90 ${DONUT_SIZE / 2} ${DONUT_SIZE / 2})`}
                    />
                  );
                })
              : null}
          </svg>
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
            <span className="text-[10px] uppercase tracking-[0.2em] text-ink/50">Total</span>
            <span className="text-xl font-semibold text-ink">{total}</span>
          </div>
        </div>
        <div className="min-w-[210px] flex-1 space-y-2">
          {total === 0 ? (
            <p className="text-xs text-ink/60">{emptyLabel}</p>
          ) : (
            data.map((item) => {
              const percent = total > 0 ? (item.value / total) * 100 : 0;
              return (
                <div key={item.label} className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 text-ink/70">
                    <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: item.color }} />
                    <span>{item.label}</span>
                  </div>
                  <span className="font-semibold text-ink">
                    {item.value} ({percent.toFixed(1)}%)
                  </span>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};

const TopCodesChartCard = ({
  title,
  subtitle,
  rows,
  accentColor,
  emptyLabel,
}: {
  title: string;
  subtitle: string;
  rows: Array<{
    codigo: string;
    empresa: string | null;
    saldo: number;
  }>;
  accentColor: string;
  emptyLabel: string;
}) => {
  const hasData = rows.length > 0;
  const maxAbs = Math.max(1, ...rows.map((row) => Math.abs(row.saldo)));

  return (
    <div className="rotas-kpi-v2-chart rounded-xl border border-sea/15 bg-white/90 p-4">
      <h4 className="text-sm font-semibold text-ink">{title}</h4>
      <p className="mt-1 text-[11px] text-ink/60">{subtitle}</p>
      {!hasData ? (
        <p className="mt-4 text-xs text-ink/60">{emptyLabel}</p>
      ) : (
        <div className="mt-4 space-y-2">
          {rows.map((row) => {
            const width = `${Math.max(8, Math.round((Math.abs(row.saldo) / maxAbs) * 100))}%`;
            const isNegative = row.saldo < 0;
            return (
              <div key={row.codigo} className="space-y-1">
                <div className="flex items-start justify-between gap-2 text-xs">
                  <span className="min-w-0 flex-1 break-words text-ink">{row.empresa ?? "Sem empresa"} - {row.codigo}</span>
                  <span className={`shrink-0 font-semibold ${isNegative ? "text-red-600" : "text-emerald-600"}`}>
                    {formatChartNumber(row.saldo)}
                  </span>
                </div>
                <div className="h-2 rounded-full bg-sea/10">
                  <div
                    className="h-2 rounded-full"
                    style={{
                      width,
                      backgroundColor: isNegative ? "#dc2626" : accentColor,
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default function KPI() {
  const { role } = useAuth();
  const canAccess = hasSupervisorAccess(role) || role === "ASSISTENTE";

  const [exportError, setExportError] = useState<string | null>(null);
  const [kpiCardDetailModal, setKpiCardDetailModal] = useState<KpiCardDetailModalState | null>(null);
  const [kpiCardDetailModalView, setKpiCardDetailModalView] = useState<KpiCardDetailModalViewState>({
    page: 1,
    search: "",
  });
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportingExcel, setExportingExcel] = useState(false);
  const defaultPeriod = getDefaultKpiDateRange();
  const [periodStartDate, setPeriodStartDate] = useState(defaultPeriod.start);
  const [periodEndDate, setPeriodEndDate] = useState(defaultPeriod.end);
  const [periodError, setPeriodError] = useState<string | null>(null);
  const [syncingKpi, setSyncingKpi] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncRunBanner, setSyncRunBanner] = useState<SyncRunBanner>(null);
  const [selectedMonth, setSelectedMonth] = useState(defaultPeriod.start.slice(0, 7));
  const chartYear = chartYearFormatter.format(new Date());
  const { data: monthData, loading: dashboardLoading, error: dashboardError } = useKpiMonthlyDashboard(
    selectedMonth ? `${selectedMonth}-01` : "", canAccess, syncRunBanner,
  );
  // The existing API returns the 12 months ending at competence. December
  // therefore supplies January–December independently of the monthly filter.
  const { data: annualData, loading: annualLoading, error: annualError } = useKpiMonthlyDashboard(
    `${chartYear}-12-01`, canAccess, syncRunBanner,
  );
  const selectedSummary = monthData?.months.find(row => row.competencia === `${selectedMonth}-01`);
  const selectedMonthLabel = selectedMonth
    ? new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric" }).format(new Date(`${selectedMonth}-01T12:00:00`))
    : "";
  const [codesSearch, setCodesSearch] = useState("");
  const [codesSortKey, setCodesSortKey] = useState<"codigo" | "empresa" | "entradas" | "saidas" | "saldo" | "categoria">("codigo");
  const [codesSortDirection, setCodesSortDirection] = useState<"asc" | "desc">("asc");
  const [codesPage, setCodesPage] = useState(1);
  const syncProgressPercent =
    syncRunBanner && syncRunBanner.total_codes > 0
      ? Math.min(100, Math.round((syncRunBanner.processed_codes / syncRunBanner.total_codes) * 100))
      : 0;
  const syncCurrentCodeDuration =
    syncRunBanner?.current_code_started_at && syncRunBanner.status === "running"
      ? Math.max(0, Math.round((Date.now() - new Date(syncRunBanner.current_code_started_at).getTime()) / 1000))
      : null;
  const syncHealthWarning = useMemo(() => {
    if (!syncRunBanner || syncRunBanner.status !== "running" || !syncRunBanner.last_progress_at) return null;
    const ageMs = Date.now() - new Date(syncRunBanner.last_progress_at).getTime();
    if (!Number.isFinite(ageMs) || ageMs < 5 * 60 * 1000) return null;
    if (ageMs < 15 * 60 * 1000) return "Sincronização sem progresso recente.";
    return "Sincronização sem atualização há muito tempo.";
  }, [syncRunBanner]);
  const kpiPeriodAnalysis = useMemo(() => {
    return (monthData?.rows ?? [])
      .map((row) => {
        const entradas = row.entradas;
        const saidas = row.saidas;
        return {
          codigo: normalizeCode(row.codigo),
          empresa: row.empresa,
          vendas: entradas,
          cancelamentos: saidas,
          saldo: entradas - saidas,
          status: resolveKpiStatus(entradas, saidas),
        };
      })
      .filter((row) => row.codigo)
      .sort((a, b) => a.codigo.localeCompare(b.codigo));
  }, [monthData]);

  const categoryBreakdown = useMemo(() => {
    const labels: Record<KpiStatus, string> = {
      so_perda: "Só perda",
      queda: "Queda",
      crescimento: "Crescimento",
      so_ganho: "Só ganho",
      neutro: "Neutro",
    };
    const statuses: KpiStatus[] = ["so_perda", "so_ganho", "crescimento", "queda", "neutro"];
    return statuses.map((status) => ({
      status,
      categoria: labels[status],
      total: kpiPeriodAnalysis.filter((row) => row.status === status).length,
    }));
  }, [kpiPeriodAnalysis]);

  const categoryDonutData = useMemo<DonutSlice[]>(
    () => [
      { label: "Só perda", value: categoryBreakdown.find((item) => item.status === "so_perda")?.total ?? 0, color: "#dc2626" },
      { label: "Só ganho", value: categoryBreakdown.find((item) => item.status === "so_ganho")?.total ?? 0, color: "#0f766e" },
      { label: "Crescimento", value: categoryBreakdown.find((item) => item.status === "crescimento")?.total ?? 0, color: "#16a34a" },
      { label: "Queda", value: categoryBreakdown.find((item) => item.status === "queda")?.total ?? 0, color: "#d97706" },
      { label: "Neutro", value: categoryBreakdown.find((item) => item.status === "neutro")?.total ?? 0, color: "#0284c7" },
    ],
    [categoryBreakdown],
  );

  const topGrowthRows = useMemo(
    () =>
    [...kpiPeriodAnalysis]
        .filter((row) => row.saldo > 0)
        .sort((a, b) => b.saldo - a.saldo)
        .slice(0, 10),
    [kpiPeriodAnalysis],
  );

  const topLossRows = useMemo(
    () =>
    [...kpiPeriodAnalysis]
        .filter((row) => row.saldo < 0)
        .sort((a, b) => a.saldo - b.saldo)
        .slice(0, 10),
    [kpiPeriodAnalysis],
  );

  const filteredRows = useMemo(() => {
    const query = codesSearch.trim().toLowerCase();
    return kpiPeriodAnalysis.filter((row) => {
      if (!query) return true;
      return [
        row.codigo,
        row.empresa ?? "",
        row.status,
        KPI_STATUS_LABELS[row.status],
        String(row.vendas ?? ""),
        String(row.cancelamentos ?? ""),
        String(row.saldo ?? ""),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query);
    });
  }, [codesSearch, kpiPeriodAnalysis]);

  useEffect(() => {
    setCodesPage(1);
  }, [codesSearch, codesSortKey, codesSortDirection, selectedMonth]);

  const filteredCodeRows = useMemo(() => {
    const rows = filteredRows;

    const direction = codesSortDirection === "asc" ? 1 : -1;
    return [...rows].sort((left, right) => {
      const leftValue =
          codesSortKey === "codigo"
          ? left.codigo
          : codesSortKey === "empresa"
            ? left.empresa ?? ""
          : codesSortKey === "categoria"
            ? KPI_STATUS_LABELS[left.status]
            : Number(codesSortKey === "entradas" ? left.vendas : codesSortKey === "saidas" ? left.cancelamentos : left.saldo);
      const rightValue =
        codesSortKey === "codigo"
          ? right.codigo
          : codesSortKey === "empresa"
            ? right.empresa ?? ""
          : codesSortKey === "categoria"
            ? KPI_STATUS_LABELS[right.status]
            : Number(codesSortKey === "entradas" ? right.vendas : codesSortKey === "saidas" ? right.cancelamentos : right.saldo);

      if (typeof leftValue === "number" && typeof rightValue === "number") {
        return (leftValue - rightValue) * direction;
      }
      return String(leftValue).localeCompare(String(rightValue), "pt-BR", { sensitivity: "base" }) * direction;
    });
  }, [codesSortDirection, codesSortKey, filteredRows]);

  const codesPageSize = 10;
  const codesTotalPages = Math.max(1, Math.ceil(filteredCodeRows.length / codesPageSize));
  const safeCodesPage = Math.min(codesPage, codesTotalPages);
  const pagedCodeRows = useMemo(() => {
    const start = (safeCodesPage - 1) * codesPageSize;
    return filteredCodeRows.slice(start, start + codesPageSize);
  }, [filteredCodeRows, safeCodesPage]);

  const summaryCards = useMemo(
    () => [
      { key: "total_codigos", label: "Total de codigos", value: kpiPeriodAnalysis.length },
      { key: "total_entradas", label: "Total de entradas", value: kpiPeriodAnalysis.reduce((sum, row) => sum + row.vendas, 0) },
      { key: "total_saidas", label: "Total de saidas", value: kpiPeriodAnalysis.reduce((sum, row) => sum + row.cancelamentos, 0) },
      { key: "so_perda", label: "Só perda", value: kpiPeriodAnalysis.filter((row) => row.status === "so_perda").length },
      { key: "queda", label: "Queda", value: kpiPeriodAnalysis.filter((row) => row.status === "queda").length },
      { key: "crescimento", label: "Crescimento", value: kpiPeriodAnalysis.filter((row) => row.status === "crescimento").length },
      { key: "so_ganho", label: "Só ganho", value: kpiPeriodAnalysis.filter((row) => row.status === "so_ganho").length },
      { key: "neutros", label: "Neutro", value: kpiPeriodAnalysis.filter((row) => row.status === "neutro").length },
    ],
    [kpiPeriodAnalysis],
  );

  const openKpiCardDetailModal = (key: string, label: string) => {
    const modalMap: Record<
      string,
      {
        title: string;
        metricLabel: string;
        rows: Array<{ empresa: string; codigo: string; value: number }>;
      }
    > = {
      total_codigos: {
        title: "Total de codigos",
        metricLabel: "Codigos",
        rows: kpiPeriodAnalysis.map((row) => ({
          empresa: row.empresa ?? "-",
          codigo: row.codigo,
          value: 1,
        })),
      },
      total_entradas: {
        title: "Total de entradas",
        metricLabel: "Entradas",
        rows: kpiPeriodAnalysis.map((row) => ({
          empresa: row.empresa ?? "-",
          codigo: row.codigo,
          value: row.vendas,
        })),
      },
      total_saidas: {
        title: "Total de saidas",
        metricLabel: "Saidas",
        rows: kpiPeriodAnalysis.map((row) => ({
          empresa: row.empresa ?? "-",
          codigo: row.codigo,
          value: row.cancelamentos,
        })),
      },
      so_perda: {
        title: "So perda",
        metricLabel: "Saidas",
        rows: kpiPeriodAnalysis
          .filter((row) => row.status === "so_perda")
          .map((row) => ({
            empresa: row.empresa ?? "-",
            codigo: row.codigo,
            value: row.cancelamentos,
          })),
      },
      queda: {
        title: "Queda",
        metricLabel: "Saidas",
        rows: kpiPeriodAnalysis
          .filter((row) => row.status === "queda")
          .map((row) => ({
            empresa: row.empresa ?? "-",
            codigo: row.codigo,
            value: row.cancelamentos,
          })),
      },
      crescimento: {
        title: "Crescimento",
        metricLabel: "Entradas",
        rows: kpiPeriodAnalysis
          .filter((row) => row.status === "crescimento")
          .map((row) => ({
            empresa: row.empresa ?? "-",
            codigo: row.codigo,
            value: row.saldo,
          })),
      },
      so_ganho: {
        title: "So ganho",
        metricLabel: "Entradas",
        rows: kpiPeriodAnalysis
          .filter((row) => row.status === "so_ganho")
          .map((row) => ({
            empresa: row.empresa ?? "-",
            codigo: row.codigo,
            value: row.vendas,
          })),
      },
      neutros: {
        title: "Neutro",
        metricLabel: "Entradas e saidas",
        rows: kpiPeriodAnalysis
          .filter((row) => row.status === "neutro")
          .map((row) => ({
            empresa: row.empresa ?? "-",
            codigo: row.codigo,
            value: row.vendas,
          })),
      },
    };

    const next = modalMap[key];
    setKpiCardDetailModal(next ?? { title: label, metricLabel: "Quantidade", rows: [] });
    setKpiCardDetailModalView({ page: 1, search: "" });
  };

  const filteredKpiCardDetailRows = useMemo(() => {
    if (!kpiCardDetailModal) return [];
    const search = kpiCardDetailModalView.search.trim().toLowerCase();
    const rows = search
      ? kpiCardDetailModal.rows.filter((row) => row.codigo.toLowerCase().includes(search))
      : kpiCardDetailModal.rows;
    return [...rows].sort((a, b) => a.codigo.localeCompare(b.codigo));
  }, [kpiCardDetailModal, kpiCardDetailModalView.search]);

  const kpiCardDetailTotalPages = Math.max(1, Math.ceil(filteredKpiCardDetailRows.length / 20));
  const kpiCardDetailPage = Math.min(kpiCardDetailModalView.page, kpiCardDetailTotalPages);
  const pagedKpiCardDetailRows = useMemo(() => {
    const start = (kpiCardDetailPage - 1) * 20;
    return filteredKpiCardDetailRows.slice(start, start + 20);
  }, [filteredKpiCardDetailRows, kpiCardDetailPage]);

  const exportKpiExcel = async () => {
    setExportError(null);
    setExportingExcel(true);
    try {
      if (!annualData) throw new Error("Aguarde o carregamento dos gráficos anuais para exportar.");
      const XLSX = await import("xlsx");
      const workbook = XLSX.utils.book_new();
      const rows = filteredCodeRows.map((row) => ({
        competencia: selectedMonth,
        codigo: row.codigo,
        empresa: row.empresa ?? "",
        status: KPI_STATUS_LABELS[row.status],
        entradas: row.vendas,
        saidas: row.cancelamentos,
        saldo: row.saldo,
      }));
      const sheet = XLSX.utils.json_to_sheet(rows);
      XLSX.utils.book_append_sheet(workbook, sheet, "kpi");
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(annualData.months), "historico_mensal");
      XLSX.writeFile(workbook, `kpi_${selectedMonth}.xlsx`);
    } catch (error) {
      console.error("KPI_EXCEL_EXPORT_ERROR", { month: selectedMonth, error });
      setExportError(error instanceof Error ? error.message : String(error));
    } finally {
      setExportingExcel(false);
    }
  };

  const exportKpiPdf = async () => {
    setExportError(null);
    setExportingPdf(true);
    const root = document.getElementById("kpi-export-root");
    if (!root) {
      setExportError("Nao foi possivel preparar o PDF do modulo KPI.");
      setExportingPdf(false);
      return;
    }

    let tempContainer: HTMLDivElement | null = null;
    try {
      const [{ default: html2canvas }, { jsPDF }] = await Promise.all([
        import("html2canvas"),
        import("jspdf"),
      ]);

      const clone = root.cloneNode(true) as HTMLElement;
      // A exportacao usa o mesmo relatorio solido de antes do tema Glass V2.
      clone.classList.remove("rotas-kpi-v2");
      clone.querySelectorAll('[data-pdf-exclude="true"]').forEach((element) => element.remove());
      clone.style.background = "#ffffff";

      tempContainer = document.createElement("div");
      tempContainer.style.position = "fixed";
      tempContainer.style.left = "-100000px";
      tempContainer.style.top = "0";
      tempContainer.style.width = `${Math.max(root.clientWidth, 1100)}px`;
      tempContainer.style.background = "#ffffff";
      tempContainer.style.zIndex = "-1";
      tempContainer.appendChild(clone);
      document.body.appendChild(tempContainer);

      try {
        const fontsReady = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready;
        if (fontsReady) await fontsReady;
      } catch {
        // ignore font readiness issues and continue
      }

      const images = Array.from(clone.querySelectorAll("img"));
      if (images.length > 0) {
        await Promise.all(
          images.map(
            (image) =>
              new Promise<void>((resolve) => {
                if (image.complete) {
                  resolve();
                  return;
                }
                image.onload = () => resolve();
                image.onerror = () => resolve();
              }),
          ),
        );
      }
      const canvas = await html2canvas(clone, {
        scale: 2,
        useCORS: true,
        backgroundColor: "#ffffff",
        foreignObjectRendering: true,
      });

      const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
      const pageWidthMm = 210;
      const pageHeightMm = 297;
      const marginMm = 10;
      const contentWidthMm = pageWidthMm - marginMm * 2;
      const contentHeightMm = pageHeightMm - marginMm * 2;

      const pageHeightPx = Math.floor((contentHeightMm * canvas.width) / contentWidthMm);
      let renderedHeightPx = 0;
      let pageIndex = 0;

      while (renderedHeightPx < canvas.height) {
        const sliceHeightPx = Math.min(pageHeightPx, canvas.height - renderedHeightPx);
        const pageCanvas = document.createElement("canvas");
        pageCanvas.width = canvas.width;
        pageCanvas.height = sliceHeightPx;
        const pageCtx = pageCanvas.getContext("2d");
        if (!pageCtx) throw new Error("Falha ao preparar paginas do PDF.");

        pageCtx.drawImage(
          canvas,
          0,
          renderedHeightPx,
          canvas.width,
          sliceHeightPx,
          0,
          0,
          canvas.width,
          sliceHeightPx,
        );

        if (pageIndex > 0) {
          pdf.addPage();
        }
        const imgData = pageCanvas.toDataURL("image/png");
        const sliceHeightMm = (sliceHeightPx * contentWidthMm) / canvas.width;
        pdf.addImage(imgData, "PNG", marginMm, marginMm, contentWidthMm, sliceHeightMm, undefined, "FAST");

        renderedHeightPx += sliceHeightPx;
        pageIndex += 1;
      }

      const now = new Date();
      const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
        now.getDate(),
      ).padStart(2, "0")}`;
      pdf.save(`kpi-${dateKey}.pdf`);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : "Falha ao gerar o PDF.");
    } finally {
      if (tempContainer && tempContainer.parentNode) {
        tempContainer.parentNode.removeChild(tempContainer);
      }
      setExportingPdf(false);
    }
  };

  const runKpiSync = async () => {
    if (syncingKpi) return;
    if (syncRunBanner?.status === "running") {
      return;
    }

    setSyncingKpi(true);
    setSyncError(null);

    const startTime = Date.parse(`${periodStartDate}T00:00:00Z`);
    const endTime = Date.parse(`${periodEndDate}T00:00:00Z`);
    const spanDays = (endTime - startTime) / 86400000 + 1;
    if (!isIsoDate(periodStartDate) || !isIsoDate(periodEndDate) || !Number.isFinite(spanDays)) {
      setPeriodError("Informe datas validas para consultar o periodo.");
      setSyncingKpi(false);
      return;
    }
    if (spanDays < 1 || spanDays > 366) {
      setPeriodError("A data inicial deve ser anterior ou igual a data final, e o periodo deve ter no maximo 366 dias.");
      setSyncingKpi(false);
      return;
    }
    setPeriodError(null);

    try {
      const run = await startKpiSync(periodStartDate, periodEndDate);
      setSyncRunBanner(run);
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : "Falha ao iniciar sincronizacao.");
    } finally {
      setSyncingKpi(false);
    }
  };

  const stopKpiSync = async () => {
    if (!syncRunBanner?.id || syncRunBanner.status !== "running") return;
    setSyncingKpi(true);
    setSyncError(null);
    try {
      const banner = await stopNativeKpiSync(syncRunBanner.id);
      setSyncRunBanner(banner);
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : "Falha ao interromper sincronizacao.");
    } finally {
      setSyncingKpi(false);
    }
  };
  useEffect(() => {
    if (!canAccess) return;
    let cancelled = false;
    let timeoutId: number | null = null;

    const refreshSyncRunBanner = async () => {
      let nextDelayMs = 30_000;
      try {
        const banner = await fetchLatestKpiSyncRun();
        if (cancelled) return;
        setSyncRunBanner(banner);
        if (banner?.status === "running") nextDelayMs = 5_000;
        if (banner?.status === "failed") {
          setSyncError(banner.error_message ?? "A sincronização falhou sem registrar os detalhes do erro.");
        } else setSyncError(null);
      } catch (error) {
        if (!cancelled) setSyncError(error instanceof Error ? error.message : "Falha ao consultar o estado da execução KPI.");
      }
      if (cancelled) return;
      timeoutId = window.setTimeout(() => {
        if (document.visibilityState === "visible" && navigator.onLine) {
          void refreshSyncRunBanner();
        } else {
          timeoutId = window.setTimeout(() => void refreshSyncRunBanner(), 30_000);
        }
      }, nextDelayMs);
    };

    void refreshSyncRunBanner();
    return () => {
      cancelled = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [canAccess]);

  if (!canAccess) {
    return (
      <div className="glass-pane rounded-2xl p-4 text-sm text-ink/70 md:p-6">
        Este modulo e restrito a supervisao e assistencia.
      </div>
    );
  }

  return (
    <div id="kpi-export-root" className="rotas-kpi-v2 space-y-4 md:space-y-6">
      <header className="rotas-kpi-v2-hero flex flex-wrap items-start justify-between gap-3">
        <div>
          <span className="rotas-kpi-v2-eyebrow">ODONTOART · INTELIGENCIA COMERCIAL</span>
          <h2 className="rotas-kpi-v2-title font-display text-2xl text-ink">KPI</h2>
          <p className="rotas-kpi-v2-description mt-2 text-sm text-ink/60">
            Indicadores mensais de entradas, saídas e status de cada empresa.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex flex-col gap-1 text-[10px] font-semibold text-ink/60">
            Data inicial
            <input type="date" value={periodStartDate} max={periodEndDate} onChange={(event) => setPeriodStartDate(event.target.value)} className="rounded-lg border border-sea/20 bg-white px-2 py-2 text-xs text-ink" />
          </label>
          <label className="flex flex-col gap-1 text-[10px] font-semibold text-ink/60">
            Data final
            <input type="date" value={periodEndDate} min={periodStartDate} onChange={(event) => setPeriodEndDate(event.target.value)} className="rounded-lg border border-sea/20 bg-white px-2 py-2 text-xs text-ink" />
          </label>
          <button
            type="button"
            onClick={() => void runKpiSync()}
            disabled={syncingKpi || syncRunBanner?.status === "running"}
            className="rounded-lg border border-sea/30 bg-sea px-3 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-60 print:hidden"
          >
            {syncingKpi ? "Iniciando..." : syncRunBanner?.status === "running" ? "Sincronização em andamento" : "Sincronizar"}
          </button>
          {syncRunBanner?.status === "running" ? (
            <button
              type="button"
              onClick={() => void stopKpiSync()}
              disabled={syncingKpi}
              className="rounded-lg border border-red-300 bg-white px-3 py-2 text-xs font-semibold text-red-700 hover:border-red-500 hover:text-red-800 disabled:opacity-60 print:hidden"
            >
              Parar
            </button>
          ) : null}
          <button
            type="button"
            onClick={exportKpiPdf}
            disabled={exportingPdf || dashboardLoading || !monthData || annualLoading || !annualData}
            data-pdf-exclude="true"
            className="rounded-lg border border-sea/30 bg-white px-3 py-2 text-xs font-semibold text-ink/70 hover:border-sea hover:text-sea disabled:opacity-60 print:hidden"
          >
            {exportingPdf ? "Gerando PDF..." : "Exportar PDF"}
          </button>
          <button
            type="button"
            onClick={exportKpiExcel}
            disabled={exportingExcel || dashboardLoading || !monthData || annualLoading || !annualData}
            className="rounded-lg border border-sea/30 bg-white px-3 py-2 text-xs font-semibold text-ink/70 hover:border-sea hover:text-sea print:hidden"
          >
            {exportingExcel ? "Gerando Excel..." : "Exportar Excel"}
          </button>
        </div>
      </header>
      <p className="rotas-kpi-v2-hint text-[11px] text-ink/55">Por padrão, o período é o mês vigente. Você pode alterar as datas e clicar em Sincronizar para consultar outro período, de até 366 dias.</p>
      {periodError ? <p className="text-xs text-red-600">{periodError}</p> : null}

      <div className="rotas-kpi-v2-status rounded-2xl border border-sea/20 bg-white/90 p-3 text-xs text-ink/70">
        {syncRunBanner?.status === "running" ? (
          <div className="space-y-2">
            <p className="font-semibold text-amber-700">Consulta de movimentacoes em andamento</p>
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-3">
                <p>
                  Processados: {syncRunBanner.processed_codes} de {syncRunBanner.total_codes} codigos
                </p>
                <p className="font-semibold text-ink">{syncProgressPercent}%</p>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-sea/10">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-amber-500 to-emerald-500 transition-all duration-300"
                  style={{ width: `${syncProgressPercent}%` }}
                />
              </div>
            </div>
            {syncRunBanner.current_code ? <p>Codigo atual: {syncRunBanner.current_code}</p> : null}
            {syncRunBanner.current_stage ? <p>Andamento: {getKpiStageLabel(syncRunBanner.current_stage)}</p> : null}
            {syncCurrentCodeDuration !== null ? <p>Tempo no codigo: {syncCurrentCodeDuration}s</p> : null}
            {syncRunBanner.current_attempt ? <p>Tentativa: {syncRunBanner.current_attempt}</p> : null}
            {syncRunBanner.last_progress_at ? <p>Última atualização: {formatDateTimeBr(syncRunBanner.last_progress_at)}</p> : null}
            {syncHealthWarning ? <p className="text-amber-700">{syncHealthWarning}</p> : null}
            <p>Falhas: {syncRunBanner.failed_codes}</p>
            <p>Iniciada em: {formatDateTimeBr(syncRunBanner.started_at)}</p>
          </div>
        ) : (
          <div className="space-y-1">
            <p className={`font-semibold ${syncRunBanner?.status === "failed" ? "text-amber-700" : syncRunBanner?.status === "success" ? "text-emerald-700" : "text-ink/70"}`}>
              {syncRunBanner?.status === "success"
                ? "Sincronização concluída."
                : syncRunBanner?.status === "failed"
                  ? "Não foi possível concluir a sincronização."
                  : "Nenhuma sincronização realizada."}
            </p>
            <div className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:gap-x-4">
              {syncRunBanner?.period_start_date && syncRunBanner?.period_end_date ? (
                <p>Período: {formatDateBr(syncRunBanner.period_start_date.slice(0, 10))} a {formatDateBr(syncRunBanner.period_end_date.slice(0, 10))}.</p>
              ) : null}
              {syncRunBanner?.finished_at ? (
                <p>Última sincronização: {formatDateTimeBr(syncRunBanner.finished_at)}.</p>
              ) : null}
            </div>
          </div>
        )}
        {syncError && <p className="mt-1 text-red-600">{syncError}</p>}
      </div>

      <div className="rotas-kpi-v2-status flex flex-wrap items-end gap-4 rounded-2xl border border-sea/20 p-4">
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
          Mês de referência
          <input type="month" value={selectedMonth} onChange={event => { setSelectedMonth(event.target.value); setKpiCardDetailModal(null); }} className="rounded-lg border border-sea/20 px-3 py-2" />
        </label>
        <p className="text-xs text-ink/60">O filtro atualiza os indicadores e empresas do mês. Os três gráficos anuais mostram janeiro a dezembro de {chartYear}.</p>
      </div>
      {dashboardLoading ? <p role="status" className="text-sm text-ink/60">Carregando indicadores mensais...</p> : null}
      {dashboardError ? <p role="alert" className="text-sm text-red-600">Não foi possível carregar os indicadores: {dashboardError}</p> : null}
      {!selectedMonth ? <p className="text-sm text-ink/60">Selecione um mês para consultar os indicadores.</p> : null}
      {monthData?.rows.length === 0 ? <p className="text-sm text-ink/60">Nenhuma sincronização disponível para {selectedMonthLabel}.</p> : null}
      {selectedSummary && selectedSummary.codigos > 0 && selectedSummary.parcial ? <p className="text-xs text-amber-700">Dados parciais: este mês contém consultas de intervalos menores que o mês completo ou uma sincronização ainda não concluída com sucesso.</p> : null}
      {monthData ? (
      <section className="rotas-kpi-v2-main rounded-2xl border border-sea/20 bg-sand/30 p-3 md:p-4" aria-label="Indicadores mensais">
        <div className="mt-3 grid gap-3 md:grid-cols-3 xl:grid-cols-6">
          {summaryCards.map((card) => (
            <button
              key={card.label}
              type="button"
              onClick={() => openKpiCardDetailModal(card.key, card.label)}
              disabled={!monthData.rows.length}
              className="rotas-kpi-v2-metric rounded-xl border border-sea/15 bg-white p-3 text-left transition hover:border-sea/40 hover:shadow-sm"
            >
              <p className="text-[11px] uppercase tracking-[0.16em] text-ink/50">{card.label}</p>
              <p className="mt-2 text-2xl font-semibold text-ink">{monthData.rows.length ? formatChartNumber(card.value) : "—"}</p>
            </button>
          ))}
        </div>

        {kpiCardDetailModal && typeof document !== "undefined"
          ? createPortal(
              <div className="rotas-kpi-v2-portal fixed inset-0 z-[70] flex items-center justify-center px-4" role="dialog" aria-modal="true" aria-labelledby="kpi-detail-dialog-title">
                <button
                  type="button"
                  className="absolute inset-0 bg-ink/40"
                  onClick={() => setKpiCardDetailModal(null)}
                />
                <div className="rotas-kpi-v2-dialog relative w-full max-w-lg rounded-3xl border border-sea/20 bg-white p-5 shadow-card">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 id="kpi-detail-dialog-title" className="font-display text-lg text-ink">{kpiCardDetailModal.title}</h3>
                      <p className="mt-1 text-xs text-ink/60">{kpiCardDetailModal.metricLabel}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setKpiCardDetailModal(null)}
                      className="rounded-lg border border-sea/30 bg-white px-2 py-1 text-xs font-semibold text-ink/70 hover:border-sea hover:text-sea"
                    >
                      Fechar
                    </button>
                  </div>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <input
                      value={kpiCardDetailModalView.search}
                      onChange={(event) =>
                        setKpiCardDetailModalView((prev) => ({
                          ...prev,
                          search: event.target.value,
                          page: 1,
                        }))
                      }
                      placeholder="Buscar codigo"
                      className="w-full rounded-lg border border-sea/20 bg-sand/10 px-3 py-2 text-xs text-ink outline-none focus:border-sea sm:w-56"
                    />
                    <span className="text-xs text-ink/60">
                      {filteredKpiCardDetailRows.length} resultado(s)
                    </span>
                  </div>
                  <div className="mt-4 max-h-[60vh] space-y-2 overflow-y-auto pr-1">
                    {pagedKpiCardDetailRows.length === 0 ? (
                      <p className="text-sm text-ink/60">Nenhum registro para exibir.</p>
                    ) : (
                      pagedKpiCardDetailRows.map((row) => (
                        <div
                          key={`${row.codigo}-${row.empresa}`}
                          className="rotas-kpi-v2-detail rounded-xl border border-sea/15 bg-sand/30 px-3 py-2 text-sm text-ink/80"
                        >
                          <p className="font-semibold text-ink">{row.empresa}</p>
                          <p className="text-xs text-ink/60">Codigo: {row.codigo}</p>
                          <p className="text-xs text-ink/60">
                            {kpiCardDetailModal.metricLabel}: {formatChartNumber(row.value)}
                          </p>
                        </div>
                      ))
                    )}
                  </div>
                  {filteredKpiCardDetailRows.length > 20 ? (
                    <div className="mt-4 flex items-center justify-between gap-3 text-xs text-ink/70">
                      <button
                        type="button"
                        onClick={() =>
                          setKpiCardDetailModalView((prev) => ({
                            ...prev,
                            page: Math.max(1, prev.page - 1),
                          }))
                        }
                        disabled={kpiCardDetailPage <= 1}
                        className="rounded-lg border border-sea/20 bg-white px-3 py-2 font-semibold disabled:opacity-50"
                      >
                        Anterior
                      </button>
                      <span>
                        Pagina {kpiCardDetailPage} de {kpiCardDetailTotalPages}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setKpiCardDetailModalView((prev) => ({
                            ...prev,
                            page: Math.min(kpiCardDetailTotalPages, prev.page + 1),
                          }))
                        }
                        disabled={kpiCardDetailPage >= kpiCardDetailTotalPages}
                        className="rounded-lg border border-sea/20 bg-white px-3 py-2 font-semibold disabled:opacity-50"
                      >
                        Proxima
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>,
              document.body,
            )
          : null}

        <div className="mt-3 grid gap-3 lg:grid-cols-3">
          <DonutChartCard
            title="Distribuicao por status"
            subtitle="Códigos únicos por status no mês selecionado."
            data={categoryDonutData}
            emptyLabel="Ainda nao existe fechamento consolidado para este grafico."
          />
          <TopCodesChartCard
            title="Top 10 Crescimentos"
            subtitle="Maiores saldos positivos no filtro atual."
            rows={topGrowthRows}
            accentColor="#16a34a"
            emptyLabel="Nenhum codigo com crescimento para este filtro."
          />
          <TopCodesChartCard
            title="Top 10 Quedas"
            subtitle="Maiores saldos negativos no filtro atual."
            rows={topLossRows}
            accentColor="#f97316"
            emptyLabel="Nenhum codigo com queda para este filtro."
          />
        </div>

      </section>
      ) : null}

      <section className="rotas-kpi-v2-main rotas-kpi-v2-annual rounded-2xl border border-sea/20 bg-sand/30 p-3 md:p-4" aria-label={`Gráficos anuais de ${chartYear}`}>
        {annualLoading ? <p role="status" className="text-sm text-ink/60">Carregando gráficos de {chartYear}...</p> : null}
        {annualError ? <p role="alert" className="text-sm text-red-600">Não foi possível carregar os gráficos anuais: {annualError}</p> : null}
        {annualData ? <KpiMonthlyCharts data={annualData.months} year={chartYear} /> : null}
      </section>

      {monthData ? (
      <section className="rotas-kpi-v2-main rounded-2xl border border-sea/20 bg-sand/30 p-3 md:p-4" aria-label="Empresas do mês selecionado">
        <div className="rotas-kpi-v2-chart-note mt-3 rounded-xl border border-sea/20 bg-white px-3 py-2 text-[11px] text-ink dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200">
          <span className="font-semibold text-ink dark:text-slate-100">Referência dos indicadores:</span>{" "}
          {selectedMonthLabel}. Cada código aparece uma única vez por mês. Uma nova consulta substitui os valores anteriores do mesmo mês.
        </div>
        <div className="rotas-kpi-v2-table-panel mt-3 rounded-xl border border-sea/20 bg-white p-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
            <p className="text-xs font-semibold text-ink">Movimentacao por codigo</p>
              <p className="mt-1 text-[11px] text-ink/60">
                Pesquise por expressao e clique nos titulos para ordenar.
              </p>
            </div>
            <input
              value={codesSearch}
              onChange={(event) => setCodesSearch(event.target.value)}
              placeholder="Pesquisar codigo, empresa, status ou quantidade"
              className="w-full max-w-sm rounded-lg border border-sea/20 bg-sand/10 px-3 py-2 text-xs text-ink outline-none focus:border-sea md:w-auto"
            />
          </div>

          <div className="rotas-kpi-v2-table-scroll mt-3 overflow-x-auto">
            <table className="rotas-kpi-v2-table w-full text-left text-xs text-ink/70">
              <thead>
                <tr className="border-b border-sea/20">
                  {[
                    ["codigo", "Codigo"],
                    ["empresa", "Empresa"],
                    ["categoria", "Status"],
                    ["entradas", "Entradas"],
                    ["saidas", "Saidas"],
                    ["saldo", "Saldo"],
                  ].map(([key, label]) => (
                    <th key={key} className="px-2 py-2">
                      <button
                        type="button"
                        onClick={() => {
                          if (codesSortKey === key) {
                            setCodesSortDirection((prev) => (prev === "asc" ? "desc" : "asc"));
                          } else {
                            setCodesSortKey(key as typeof codesSortKey);
                            setCodesSortDirection("asc");
                          }
                        }}
                        className="inline-flex items-center gap-1 font-semibold text-ink hover:text-sea"
                      >
                        {label}
                        {codesSortKey === key ? (
                          <span className="text-[10px] text-ink/50">{codesSortDirection === "asc" ? "↑" : "↓"}</span>
                        ) : null}
                      </button>
                    </th>
                  ))}
                  <th scope="col" className="px-2 py-2 text-center font-semibold text-ink">Histórico</th>
                </tr>
              </thead>
              <tbody>
                {filteredCodeRows.length === 0 ? (
                  <tr>
                    <td className="px-2 py-4 text-center text-xs text-ink/50" colSpan={7}>
                      Nenhum codigo encontrado.
                    </td>
                  </tr>
                ) : (
                  pagedCodeRows.map((row) => (
                    <tr key={row.codigo} className="border-b border-sea/10">
                      <td className="px-2 py-2 font-semibold text-ink">{row.codigo}</td>
                      <td className="px-2 py-2">{row.empresa ?? "-"}</td>
                      <td className="px-2 py-2">{KPI_STATUS_LABELS[row.status]}</td>
                      <td className="px-2 py-2">{formatChartNumber(row.vendas)}</td>
                      <td className="px-2 py-2">{formatChartNumber(row.cancelamentos)}</td>
                      <td className={`px-2 py-2 font-semibold ${row.saldo >= 0 ? "text-emerald-700" : "text-red-600"}`}>{formatChartNumber(row.saldo)}</td>
                      <td className="px-2 py-1 text-center"><KpiCodeHistory codigo={row.codigo} empresa={row.empresa} /></td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {filteredCodeRows.length > 0 ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-sea/10 pt-3 text-xs text-ink/60">
              <p>
                Mostrando {Math.min((safeCodesPage - 1) * codesPageSize + 1, filteredCodeRows.length)}-
                {Math.min(safeCodesPage * codesPageSize, filteredCodeRows.length)} de {filteredCodeRows.length}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setCodesPage((prev) => Math.max(1, prev - 1))}
                  disabled={safeCodesPage === 1}
                  className="rounded-lg border border-sea/20 px-3 py-1.5 font-semibold text-ink disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Anterior
                </button>
                <span className="min-w-20 text-center font-semibold text-ink">
                  {safeCodesPage}/{codesTotalPages}
                </span>
                <button
                  type="button"
                  onClick={() => setCodesPage((prev) => Math.min(codesTotalPages, prev + 1))}
                  disabled={safeCodesPage === codesTotalPages}
                  className="rounded-lg border border-sea/20 px-3 py-1.5 font-semibold text-ink disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Proxima
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {exportError && <p className="mt-3 text-xs text-red-500">{exportError}</p>}
      </section>
      ) : null}
    </div>
  );
}


