import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useState } from "react";
import type { KpiMonthSummary } from "../lib/kpiApi";
import { formatDateTimeBr } from "../lib/dateFormat";

const number = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const formatNumber = (value: number) => number.format(value);
const months = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
const statusSeries = [
  { key: "so_perda", name: "Só perda", color: "#1f4e94" },
  { key: "queda", name: "Queda", color: "#3a843f" },
  { key: "crescimento", name: "Crescimento", color: "#ac4f23" },
  { key: "so_ganho", name: "Só ganho", color: "#d9a337" },
  { key: "neutro", name: "Neutro", color: "#7849d1" },
] as const;

type ChartRow = KpiMonthSummary & { mes: string; mesAno: string };
type Series = { key: keyof ChartRow; name: string; color: string };
const tooltipStyle = { background: "#171717", border: "1px solid #414141", borderRadius: 8, color: "#eee", fontSize: 13 };
const tick = { fill: "#666", fontSize: 11, fontFamily: "Arial, sans-serif" };

function MonthlyLineChart({ title, description, data, series, showLegend = true, fromZero = true }: {
  title: string; description: string; data: ChartRow[]; series: readonly Series[]; showLegend?: boolean; fromZero?: boolean;
}) {
  const [compact, setCompact] = useState(false);
  const axisTick = { ...tick, fontSize: compact ? 10 : 11 };
  const hasData = data.some(row => series.some(item => typeof row[item.key] === "number"));
  const values = data.flatMap(row => series.flatMap(item => typeof row[item.key] === "number" ? [row[item.key] as number] : []));
  const min = hasData ? Math.min(...values) : 0;
  const max = hasData ? Math.max(...values) : 0;
  const span = Math.max(1, max - min || max * 0.1);
  const magnitude = 10 ** Math.floor(Math.log10(fromZero ? Math.max(1, max / 4) : span));
  const lower = fromZero ? 0 : Math.max(0, Math.floor((min - span * 0.1) / magnitude) * magnitude);
  const upper = fromZero ? max : Math.ceil((max + span * 0.1) / magnitude) * magnitude;
  const step = fromZero ? Math.max(1, Math.ceil(max / 4 / magnitude) * magnitude) : Math.max(1, Math.ceil((upper - lower) / 4));
  const ticks = Array.from({ length: 5 }, (_, index) => lower + index * step);
  return (
    <section className="rotas-kpi-v2-chart min-w-0 rounded-xl border border-sea/15 p-2 sm:p-4" aria-label={title}>
      <h4 className="text-sm font-semibold text-ink">{title}</h4>
      <p className="mb-3 mt-1 text-[11px] text-ink/60">{description}</p>
      {hasData ? (
        <div className="w-full min-w-0 rounded-lg bg-black p-1 sm:p-2" aria-label={`Gráfico: ${title}`}>
            <ResponsiveContainer width="100%" minWidth={0} height={360} onResize={width => setCompact(width < 480)}>
              <LineChart data={data} margin={{ top: 12, right: 12, bottom: 8, left: 0 }} accessibilityLayer>
                <CartesianGrid vertical={false} stroke="#171717" strokeDasharray="3 3" />
                <XAxis dataKey={showLegend || compact ? "mes" : "mesAno"} tick={axisTick} axisLine={false} tickLine={false} interval={0}
                  angle={compact ? -90 : 0} textAnchor={compact ? "end" : "middle"} height={compact ? 40 : 30} padding={{ left: 8, right: 8 }} />
                <YAxis tick={axisTick} tickLine={false} axisLine={false} tickFormatter={formatNumber} allowDecimals={false} ticks={ticks} width={compact ? 54 : 62} domain={[ticks[0], ticks[4]]} />
                <Tooltip contentStyle={tooltipStyle} labelFormatter={(_, payload) => {
                  const row = payload[0]?.payload as ChartRow | undefined;
                  if (!row) return "";
                  return showLegend ? `${row.mesAno}${row.parcial ? " · parcial" : ""}`
                    : `${row.mesAno} · leitura em ${formatDateTimeBr(row.vidas_lidas_em)}`;
                }} formatter={(value) => value == null ? "Sem dados" : formatNumber(Number(value))} />
                {showLegend ? <Legend itemSorter={item => series.findIndex(serie => serie.key === item.dataKey)} iconType="circle" iconSize={8} wrapperStyle={{ paddingTop: 16, fontSize: 11, color: "#ccc" }} formatter={value => <span style={{ color: "#ccc" }}>{value}</span>} /> : null}
                {series.map(item => <Line key={item.key} dataKey={item.key} name={item.name} type="linear" stroke={item.color} strokeWidth={2}
                  dot={{ r: compact ? 3 : 4, fill: item.color, stroke: "#414141", strokeWidth: 2 }} activeDot={{ r: 6 }} connectNulls={false} isAnimationActive={false} />)}
              </LineChart>
            </ResponsiveContainer>
        </div>
      ) : <p className="py-12 text-center text-sm text-ink/60">Nenhum dado disponível para este período.</p>}
    </section>
  );
}

export default function KpiMonthlyCharts({ data, year }: { data: KpiMonthSummary[]; year: string }) {
  const [compact, setCompact] = useState(false);
  const axisTick = { ...tick, fontSize: compact ? 10 : 11 };
  const rows: ChartRow[] = data.map(row => {
    const [year, month] = row.competencia.split("-");
    const label = months[Number(month) - 1];
    return { ...row, mes: label, mesAno: `${label}/${year.slice(-2)}` };
  });
  return (
    <div className="mt-3 grid min-w-0 gap-3 xl:grid-cols-2">
      <MonthlyLineChart title="Evolução mensal por status" description={`Quantidade de códigos únicos em cada status, de janeiro a dezembro de ${year}.`} data={rows} series={statusSeries} />
      <MonthlyLineChart title={`Total de vidas ativas — ${year}`} description="Última leitura completa registrada em cada mês, por código único. Meses sem leitura ficam sem dados." data={rows}
        series={[{ key: "total_vidas", name: "Vidas ativas", color: "#1f4e94" }]} showLegend={false} fromZero={false} />
      <section className="rotas-kpi-v2-chart min-w-0 rounded-xl border border-sea/15 p-2 sm:p-4 xl:col-span-2" aria-label="Entradas x saídas por mês">
        <h4 className="text-sm font-semibold text-ink">Entradas x saídas por mês</h4>
        <p className="mb-3 mt-1 text-[11px] text-ink/60">Movimentações de janeiro a dezembro de {year}, sem somar sincronizações repetidas.</p>
        {rows.some(row => row.codigos > 0) ? <div className="w-full min-w-0 rounded-lg bg-black p-1 sm:p-2" aria-label="Gráfico de entradas e saídas por mês">
          <ResponsiveContainer width="100%" minWidth={0} height={360} onResize={width => setCompact(width < 480)}>
            <BarChart data={rows} margin={{ top: 12, right: 12, bottom: 8, left: 0 }} accessibilityLayer>
              <CartesianGrid vertical={false} stroke="#171717" strokeDasharray="3 3" />
              <XAxis dataKey={compact ? "mes" : "mesAno"} tick={axisTick} axisLine={false} tickLine={false} interval={0}
                angle={compact ? -90 : 0} textAnchor={compact ? "end" : "middle"} height={compact ? 40 : 30} />
              <YAxis tick={axisTick} axisLine={false} tickLine={false} tickFormatter={formatNumber} allowDecimals={false} width={compact ? 54 : 62} />
              <Tooltip contentStyle={tooltipStyle} cursor={{ fill: "#ffffff0a" }} formatter={value => value == null ? "Sem dados" : formatNumber(Number(value))} />
              <Legend iconType="circle" iconSize={8} wrapperStyle={{ paddingTop: 16, fontSize: 11 }} formatter={value => <span style={{ color: "#ccc" }}>{value}</span>} />
              <Bar dataKey="entradas" name="Entradas" fill="#16a34a" radius={[4, 4, 0, 0]} isAnimationActive={false} />
              <Bar dataKey="saidas" name="Saídas" fill="#dc2626" radius={[4, 4, 0, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div> : <p className="py-12 text-center text-sm text-ink/60">Nenhuma movimentação disponível para este período.</p>}
      </section>
    </div>
  );
}
