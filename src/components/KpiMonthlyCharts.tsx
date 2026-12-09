import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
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
const tick = { fill: "#666", fontSize: 13, fontFamily: "Arial, sans-serif" };

function MonthlyLineChart({ title, description, data, series, showLegend = true, fromZero = true }: {
  title: string; description: string; data: ChartRow[]; series: readonly Series[]; showLegend?: boolean; fromZero?: boolean;
}) {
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
    <section className="rotas-kpi-v2-chart min-w-0 rounded-xl border border-sea/15 p-4" aria-label={title}>
      <h4 className="text-sm font-semibold text-ink">{title}</h4>
      <p className="mb-3 mt-1 text-[11px] text-ink/60">{description}</p>
      {hasData ? (
        <div className="overflow-x-auto rounded-lg bg-black p-2" tabIndex={0} aria-label={`Gráfico: ${title}`}>
          <div className="min-w-[640px]">
            <ResponsiveContainer width="100%" height={390}>
              <LineChart data={data} margin={{ top: 12, right: 18, bottom: 8, left: 4 }} accessibilityLayer>
                <CartesianGrid vertical={false} stroke="#171717" strokeDasharray="3 3" />
                <XAxis dataKey={showLegend ? "mes" : "mesAno"} tick={tick} axisLine={false} tickLine={false} interval={0} padding={{ left: 12, right: 8 }} />
                <YAxis tick={tick} tickLine={false} axisLine={false} tickFormatter={formatNumber} allowDecimals={false} ticks={ticks} width={62} domain={[ticks[0], ticks[4]]} />
                <Tooltip contentStyle={tooltipStyle} labelFormatter={(_, payload) => {
                  const row = payload[0]?.payload as ChartRow | undefined;
                  if (!row) return "";
                  return showLegend ? `${row.mesAno}${row.parcial ? " · parcial" : ""}`
                    : `${row.mesAno} · leitura em ${formatDateTimeBr(row.vidas_lidas_em)}`;
                }} formatter={(value) => value == null ? "Sem dados" : formatNumber(Number(value))} />
                {showLegend ? <Legend itemSorter={item => series.findIndex(serie => serie.key === item.dataKey)} iconType="circle" iconSize={10} wrapperStyle={{ paddingTop: 22, fontSize: 13, color: "#ccc" }} formatter={value => <span style={{ color: "#ccc" }}>{value}</span>} /> : null}
                {series.map(item => <Line key={item.key} dataKey={item.key} name={item.name} type="linear" stroke={item.color} strokeWidth={2}
                  dot={{ r: 4, fill: item.color, stroke: "#414141", strokeWidth: 2 }} activeDot={{ r: 6 }} connectNulls={false} isAnimationActive={false} />)}
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      ) : <p className="py-12 text-center text-sm text-ink/60">Nenhum dado disponível para este período.</p>}
      {hasData ? <p className="mt-2 text-[11px] text-ink/60 sm:hidden">Deslize o gráfico para ver todos os meses.</p> : null}
    </section>
  );
}

export default function KpiMonthlyCharts({ data, year }: { data: KpiMonthSummary[]; year: string }) {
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
      <section className="rotas-kpi-v2-chart min-w-0 rounded-xl border border-sea/15 p-4 xl:col-span-2" aria-label="Entradas x saídas por mês">
        <h4 className="text-sm font-semibold text-ink">Entradas x saídas por mês</h4>
        <p className="mb-3 mt-1 text-[11px] text-ink/60">Movimentações de janeiro a dezembro de {year}, sem somar sincronizações repetidas.</p>
        {rows.some(row => row.codigos > 0) ? <div className="overflow-x-auto rounded-lg bg-black p-2" tabIndex={0} aria-label="Gráfico de entradas e saídas por mês"><div className="min-w-[640px]">
          <ResponsiveContainer width="100%" height={390}>
            <BarChart data={rows} margin={{ top: 12, right: 18, bottom: 8, left: 4 }} accessibilityLayer>
              <CartesianGrid vertical={false} stroke="#171717" strokeDasharray="3 3" />
              <XAxis dataKey="mesAno" tick={tick} axisLine={false} tickLine={false} interval={0} />
              <YAxis tick={tick} axisLine={false} tickLine={false} tickFormatter={formatNumber} allowDecimals={false} width={62} />
              <Tooltip contentStyle={tooltipStyle} cursor={{ fill: "#ffffff0a" }} formatter={value => value == null ? "Sem dados" : formatNumber(Number(value))} />
              <Legend iconType="circle" iconSize={10} wrapperStyle={{ paddingTop: 22, fontSize: 13 }} formatter={value => <span style={{ color: "#ccc" }}>{value}</span>} />
              <Bar dataKey="entradas" name="Entradas" fill="#16a34a" radius={[4, 4, 0, 0]} isAnimationActive={false} />
              <Bar dataKey="saidas" name="Saídas" fill="#dc2626" radius={[4, 4, 0, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div></div> : <p className="py-12 text-center text-sm text-ink/60">Nenhuma movimentação disponível para este período.</p>}
        {rows.some(row => row.codigos > 0) ? <p className="mt-2 text-[11px] text-ink/60 sm:hidden">Deslize o gráfico para ver todos os meses.</p> : null}
      </section>
    </div>
  );
}
