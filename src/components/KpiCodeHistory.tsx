import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChartNoAxesCombined, LoaderCircle, X } from "lucide-react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { fetchKpiCodeHistory, type KpiCodeHistoryMonth } from "../lib/kpiApi";
import { formatDateBr, formatDateTimeBr } from "../lib/dateFormat";
import { KPI_STATUS_SERIES } from "../lib/kpiStatus";

type Props = { codigo: string; empresa: string | null };
type HistoryState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; months: KpiCodeHistoryMonth[] };
type ChartRow = KpiCodeHistoryMonth & { mes: string; status: typeof KPI_STATUS_SERIES[number] | null; level: number | null };

const monthFormatter = new Intl.DateTimeFormat("pt-BR", { month: "short", year: "2-digit", timeZone: "UTC" });
const formatMonth = (competencia: string) => monthFormatter.format(new Date(`${competencia}T12:00:00Z`)).replace(". de ", "/");

function HistoryChart({ months }: { months: KpiCodeHistoryMonth[] }) {
  const [compact, setCompact] = useState(false);
  const data: ChartRow[] = months.map(month => {
    const status = month.categoria === null ? null : KPI_STATUS_SERIES.find(item => item.category === month.categoria)!;
    return { ...month, mes: formatMonth(month.competencia), status, level: status === null ? null : status.level };
  });
  const tick = { fill: "#888", fontSize: compact ? 10 : 11, fontFamily: "Arial, sans-serif" };

  return (
    <>
      <p className="mb-3 text-xs text-ink/60">
        {formatMonth(months[0].competencia)} a {formatMonth(months[11].competencia)} · Últimos 12 meses até o mês atual.
        {" "}Meses sem registro ficam sem ponto na linha. Leituras parciais estão sinalizadas nos detalhes.
      </p>
      {data.some(row => row.status !== null) ? (
        <div className="min-w-0 rounded-lg bg-black p-1 sm:p-2" aria-label="Gráfico do histórico mensal de status">
          <ResponsiveContainer width="100%" minWidth={0} height={360} onResize={width => setCompact(width < 580)}>
            <LineChart data={data} margin={{ top: 20, right: 12, bottom: 8, left: 0 }} accessibilityLayer>
              <CartesianGrid vertical={false} stroke="#171717" strokeDasharray="3 3" />
              <XAxis dataKey="mes" tick={tick} axisLine={false} tickLine={false} interval={0}
                angle={compact ? -90 : 0} textAnchor={compact ? "end" : "middle"} height={compact ? 58 : 30} padding={{ left: 8, right: 8 }} />
              <YAxis domain={[0, 4]} ticks={[0, 1, 2, 3, 4]} width={compact ? 76 : 90} tick={tick} axisLine={false} tickLine={false}
                tickFormatter={level => KPI_STATUS_SERIES.find(item => item.level === level)!.name} />
              <Tooltip filterNull={false} content={({ active, payload }) => {
                const row = payload?.[0]?.payload as ChartRow | undefined;
                if (!active || !row) return null;
                return (
                  <div className="max-w-64 rounded-lg border border-[#414141] bg-[#171717] p-3 text-xs text-[#eee]">
                    <p className="font-semibold">{row.mes}{row.parcial ? " · parcial" : ""}</p>
                    <p className="mt-1">Status: {row.status?.name ?? "Sem dados"}</p>
                    {row.status ? <>
                      <p className="mt-1">Entradas: {row.entradas} · Saídas: {row.saidas} · Saldo: {row.saldo}</p>
                      <p className="mt-1">{row.period_start_date && row.period_end_date
                        ? `Período: ${formatDateBr(row.period_start_date)} a ${formatDateBr(row.period_end_date)}`
                        : "Período da leitura não informado."}</p>
                      <p className="mt-1">Leitura: {formatDateTimeBr(row.consultado_em)}</p>
                    </> : null}
                  </div>
                );
              }} />
              <Line dataKey="level" name="Status" type="linear" stroke="#70dcb4" strokeWidth={2}
                connectNulls={false} isAnimationActive={false} activeDot={{ r: 6, stroke: "#eee" }}
                dot={({ cx, cy, payload }: { cx?: number; cy?: number; payload?: ChartRow }) => payload?.status ? (
                  <circle key={payload.competencia} cx={cx} cy={cy} r={compact ? 3 : 4} fill={payload.status.color} stroke="#414141" strokeWidth={2}>
                    <title>{payload.mes}: {payload.status.name}{payload.parcial ? " (parcial)" : ""}</title>
                  </circle>
                ) : <g />} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      ) : <p className="py-12 text-center text-sm text-ink/60">Nenhum histórico disponível para este código nos últimos 12 meses.</p>}
      <details className="mt-4 text-xs text-ink/70">
        <summary className="cursor-pointer font-semibold text-ink">Detalhes por mês</summary>
        <ul className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {data.map(row => (
            <li key={row.competencia} className="flex items-center justify-between gap-2 rounded-lg border border-sea/15 p-2">
              <span>{row.mes}</span>
              <span className="flex items-center gap-1.5">
                {row.status ? <span className="h-2 w-2 rounded-full" style={{ backgroundColor: row.status.color }} aria-hidden="true" /> : null}
                {row.status?.name ?? "Sem dados"}{row.parcial ? " · parcial" : ""}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

function HistoryDialog({ codigo, empresa, onClose }: Props & { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [state, setState] = useState<HistoryState>({ status: "loading" });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      dialog.close();
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void fetchKpiCodeHistory(codigo)
      .then(months => { if (active) setState({ status: "ready", months }); })
      .catch(error => {
        console.error("KPI_CODE_HISTORY_ERROR", { codigo, error });
        if (active) setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
      });
    return () => { active = false; };
  }, [codigo]);

  return createPortal(
    <dialog ref={dialogRef} className="rotas-kpi-v2-portal rotas-kpi-v2-history-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-company`}
      onClose={() => { if (!dialogRef.current?.open) onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) dialogRef.current?.close(); }}>
      <div className="rotas-kpi-v2-history-content p-3 sm:p-5">
        <header className="mb-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 id={`${id}-title`} className="text-base font-semibold text-ink">Histórico de status</h3>
            <p id={`${id}-company`} className="mt-1 break-words text-xs text-ink/60">Código {codigo}{empresa ? ` · ${empresa}` : ""}</p>
          </div>
          <button type="button" className="shrink-0 rounded-lg border border-sea/20 p-2 text-ink" aria-label="Fechar histórico"
            onClick={() => dialogRef.current?.close()}><X size={18} aria-hidden="true" /></button>
        </header>
        {state.status === "loading" ? <p role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-ink/60">
          <LoaderCircle size={18} className="animate-spin" aria-hidden="true" /> Carregando histórico do código {codigo}...
        </p> : state.status === "error" ? <p role="alert" className="py-8 text-sm text-red-600">
          Não foi possível carregar o histórico do código {codigo}: {state.message}
        </p> : <HistoryChart months={state.months} />}
      </div>
    </dialog>,
    document.body,
  );
}

export default function KpiCodeHistory({ codigo, empresa }: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-sea/20 text-ink hover:text-sea"
      title={`Ver histórico do código ${codigo}`} aria-label={`Ver histórico do código ${codigo}`} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <ChartNoAxesCombined size={18} aria-hidden="true" />
    </button>
    {open ? <HistoryDialog key={codigo} codigo={codigo} empresa={empresa} onClose={() => setOpen(false)} /> : null}
  </>;
}
