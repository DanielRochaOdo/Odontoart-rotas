import { Fragment, useEffect, useMemo, useState } from "react";
import { Building2, History, LoaderCircle, RefreshCw, RotateCcw, ShieldCheck, SlidersHorizontal, UploadCloud } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { normalizeSearchText } from "../lib/textNormalize";
import { getSyncOverview, getSyncItems, getSyncRuns, startErpSync, type SyncItem, type SyncRun, type SyncStartRequest } from "../lib/erpSyncApi";
import SyncResultDetails from "../components/SyncResultDetails";
import "./sync.css";

const numberFormat = new Intl.NumberFormat("pt-BR");
const dateFormat = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const formatNumber = (value: number) => numberFormat.format(value);
const formatDate = (value: string) => dateFormat.format(new Date(value));
const counted = (value: number, singular: string, plural: string) => `${formatNumber(value)} ${value === 1 ? singular : plural}`;
const modeLabels = { all: "Geral", selected: "Por códigos", retry: "Reprocessamento" };
const statusLabels: Record<SyncItem["status"], string> = { pending: "Aguardando", processing: "Consultando ERP", updated: "Atualizado", no_changes: "Sem alteração", failed: "Falha", erp_not_found: "Não encontrado no ERP", local_not_found: "Não encontrado localmente" };
const badgeClass = (status: string) => status === "updated" || status === "completed" ? "sync-success" : status === "failed" || status === "local_not_found" ? "sync-danger" : status === "erp_not_found" || status === "completed_with_errors" ? "sync-warning" : "sync-neutral";
const runLabel = (run: SyncRun) => run.status === "running" ? "Sincronização em andamento" : run.status === "completed" ? "Concluída" : "Concluída com pendências";
const parseCodes = (text: string) => [...new Set(text.split(/[\n,;]+/).map((code) => code.trim()).filter(Boolean))];
type ViewData = { overview: Awaited<ReturnType<typeof getSyncOverview>>; results: Awaited<ReturnType<typeof getSyncItems>> | null; history: Awaited<ReturnType<typeof getSyncRuns>> | null };
type ViewState = { key: string; data: ViewData; error?: never } | { key: string; data?: never; error: string };

export default function Sync() {
  const { role, loading } = useAuth();
  if (loading) return <p className="p-6 text-ink" role="status">Carregando...</p>;
  if (role !== "ADMIN") return <section className="glass-pane rounded-2xl p-6"><h2 className="font-display text-2xl text-ink">Sync</h2><p className="mt-2 text-ink" role="alert">Acesso restrito ao administrador.</p></section>;
  return <SyncContent />;
}

function Pagination({ page, total, onPage }: { page: number; total: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / 20));
  return <div className="sync-pagination"><span>Página {page + 1} de {pages}</span><button className="sync-button" disabled={page === 0} onClick={() => onPage(page - 1)}>Anterior</button><button className="sync-button" disabled={page + 1 >= pages} onClick={() => onPage(page + 1)}>Próxima</button></div>;
}

function SyncContent() {
  const [tab, setTab] = useState<"sync" | "runs" | "rules">("sync");
  const [runId, setRunId] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [historyPage, setHistoryPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [view, setView] = useState<ViewState | null>(null);
  const [codesText, setCodesText] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [fileMessage, setFileMessage] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const codes = useMemo(() => parseCodes(codesText), [codesText]);
  const key = JSON.stringify([tab, runId, page, historyPage, refresh]);
  useEffect(() => {
    if (tab === "rules") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const overview = await getSyncOverview();
        const id = runId ?? overview.latest?.id;
        const [results, history] = await Promise.all([
          id && tab === "sync" ? getSyncItems(id, page * 20) : Promise.resolve(null),
          tab === "runs" ? getSyncRuns(historyPage * 20) : Promise.resolve(null),
        ]);
        if (!active) return;
        setView({ key, data: { overview, results, history } });
        timer = setTimeout(() => void load(), overview.latest?.status === "running" ? 3000 : 15000);
      } catch (reason) {
        if (active) setView({ key, error: reason instanceof Error ? reason.message : String(reason) });
      }
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [tab, runId, page, historyPage, key]);
  const current = view?.key === key ? view : null;
  const data = current?.data;
  const run = data?.results?.run;
  const running = data?.overview.latest?.status === "running";
  const start = async (request: SyncStartRequest) => {
    setBusy(true); setActionError(null);
    try {
      const result = await startErpSync(request);
      setRunId(result.run.id); setPage(0); setDetailId(null); setTab("sync"); setRefresh((value) => value + 1);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
      setRefresh((value) => value + 1);
    } finally { setBusy(false); }
  };
  const upload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]; event.target.value = "";
    if (!file) return;
    setFileMessage(null); setActionError(null);
    try {
      if (!/\.(csv|xlsx|xls)$/i.test(file.name)) throw new Error("Use um arquivo CSV, XLSX ou XLS.");
      const XLSX = await import("xlsx");
      const book = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const sheet = book.Sheets[book.SheetNames[0]];
      if (!sheet) throw new Error("O arquivo não possui uma planilha.");
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });
      if (!rows.length) throw new Error("Nenhum código encontrado no arquivo.");
      const columns = Object.keys(rows[0]);
      const column = columns.find((entry) => ["codigo", "cod_1", "cod"].includes(normalizeSearchText(entry))) ?? columns[0];
      const imported = rows.map((row) => row[column]).filter((value) => value !== null && value !== undefined).map(String).map((value) => value.trim()).filter(Boolean);
      if (!imported.length) throw new Error("Nenhum código encontrado na coluna selecionada.");
      setCodesText((previous) => [...new Set([...parseCodes(previous), ...imported])].join("\n"));
      setFileMessage(`${formatNumber(imported.length)} códigos lidos de ${file.name}.`);
    } catch (reason) { setActionError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const selectRun = (id: string | null) => { setRunId(id); setPage(0); setDetailId(null); setTab("sync"); };

  return <div className="sync-page">
    <header className="sync-heading"><div><div className="sync-eyebrow">ODONTOART · AGENDA+</div><h2>Sync</h2><p>Mantenha os cadastros e os reajustes atualizados.</p></div><span className="sync-access"><ShieldCheck size={17} /> Admin</span></header>
    <nav className="sync-tabs" aria-label="Áreas do Sync">
      <button aria-pressed={tab === "sync"} onClick={() => setTab("sync")}><RefreshCw size={17} /> Sincronizar</button>
      <button aria-pressed={tab === "runs"} onClick={() => setTab("runs")}><History size={17} /> Execuções</button>
      <button aria-pressed={tab === "rules"} onClick={() => setTab("rules")}><SlidersHorizontal size={17} /> Regras de atualização</button>
    </nav>
    {actionError && <p className="sync-error" role="alert">{actionError}</p>}
    {tab === "rules" ? <SyncRules /> : current?.error ? <section className="sync-panel sync-error" role="alert"><p>{current.error}</p><button className="sync-button" onClick={() => setRefresh((value) => value + 1)}>Tentar novamente</button></section> : !data ? <p className="sync-loading" role="status"><LoaderCircle size={18} className="animate-spin" /> Carregando Sync...</p> : tab === "runs" ? <section className="sync-panel sync-stack">
      <div><h3>Execuções anteriores</h3><p>Consulte quem iniciou, os resultados e as alterações de cada execução.</p></div>
      {data.history?.runs.map((entry) => <div className="sync-run-row" key={entry.id}><div><strong>{formatDate(entry.started_at)}</strong><small>{modeLabels[entry.mode]} · {entry.requested_by_name} · {formatNumber(entry.total_codes)} códigos</small></div><span className={`sync-badge ${badgeClass(entry.status)}`}>{runLabel(entry)}</span><button className="sync-text-button" onClick={() => selectRun(entry.id)}>Ver resultados</button></div>)}
      {!data.history?.total && <p>Nenhuma execução registrada.</p>}
      {data.history && data.history.total > 20 && <Pagination page={historyPage} total={data.history.total} onPage={setHistoryPage} />}
    </section> : <div className="sync-stack">
      <section className="sync-panel sync-start">
        <div className="sync-action-row"><div><h3>Sincronização geral</h3><p>Todos os códigos cadastrados, incluindo matrizes e filiais.</p></div><button className="sync-button sync-primary" disabled={busy || running || !data.overview.scope.unique_codes} onClick={() => void start({ mode: "all" })}>{busy ? <LoaderCircle size={17} className="animate-spin" /> : <RefreshCw size={17} />} {running ? "Sincronização em andamento" : busy ? "Iniciando..." : "Sincronizar todas"}</button></div>
        <div className="sync-scope"><span><strong>{formatNumber(data.overview.scope.unique_codes)}</strong> códigos únicos</span><span><strong>{formatNumber(data.overview.scope.linked_companies)}</strong> cadastros vinculados</span><span className="sync-warning-text">{formatNumber(data.overview.scope.companies_without_code)} cadastros sem código</span></div>
        {running && run?.id !== data.overview.latest?.id && <button className="sync-text-button" onClick={() => selectRun(null)}>Acompanhar execução em andamento</button>}
        <details className="sync-targeted"><summary>Sincronizar códigos específicos</summary><div className="sync-targeted-content">
          <label>Códigos<textarea rows={3} aria-label="Códigos para sincronizar" placeholder="239, 481, 705" value={codesText} onChange={(event) => setCodesText(event.target.value)} /></label>
          <label className="sync-upload"><UploadCloud size={17} /> Importar CSV ou XLSX<input type="file" accept=".csv,.xlsx,.xls" onChange={(event) => void upload(event)} /></label>
          <small>Use a coluna codigo ou a primeira coluna do arquivo. Até 1.000 códigos por seleção.</small>
          {fileMessage && <p role="status">{fileMessage}</p>}
          <div className="sync-action-row"><span>{formatNumber(codes.length)} códigos na seleção</span><button className="sync-button" disabled={busy || running || !codes.length || codes.length > 1000} onClick={() => void start({ mode: "selected", codes })}>Sincronizar seleção</button></div>
        </div></details>
      </section>
      {!run ? <section className="sync-panel"><h3>Nenhuma sincronização registrada</h3><p>Inicie a sincronização geral para acompanhar o progresso e as alterações.</p></section> : <>
        <section className="sync-panel sync-stack" aria-label="Acompanhamento da execução">
          <div className="sync-action-row"><div><div className="sync-eyebrow">{run.status === "running" ? "EXECUÇÃO ATUAL" : "RESULTADO DA EXECUÇÃO"}</div><h3>{runLabel(run)}</h3><p>{formatDate(run.started_at)} · {run.requested_by_name} · {modeLabels[run.mode]}</p></div><span className={`sync-badge ${badgeClass(run.status)}`}>Falhas: {run.failed + run.local_not_found} · Não encontrados no ERP: {run.erp_not_found}</span></div>
          <div><div className="sync-progress-caption"><span>{formatNumber(run.processed_codes)} de {formatNumber(run.total_codes)} códigos consultados</span><strong>{Math.round(run.processed_codes / run.total_codes * 100)}%</strong></div><progress aria-label="Códigos consultados" value={run.processed_codes} max={run.total_codes} /></div>
          {run.status === "running" && <p className="sync-continuation" role="status">Você pode sair desta tela. A sincronização continuará no servidor.</p>}
          {run.status === "running" && Date.now() - new Date(run.last_progress_at).getTime() > 60000 && <p className="sync-warning-note" role="alert">Sem progresso desde {formatDate(run.last_progress_at)}. A execução pode estar interrompida; confira os serviços do servidor.</p>}
          <div className="sync-stats">{[["Atualizados", run.updated], ["Sem alteração", run.no_changes], ["Falhas", run.failed + run.local_not_found], ["Não encontrados no ERP", run.erp_not_found]].map(([label, count]) => <div key={label}><span>{label}</span><strong>{formatNumber(Number(count))}</strong></div>)}</div>
          <div className="sync-summary-note"><span><Building2 size={16} /> {counted(run.updated_companies, "cadastro atualizado", "cadastros atualizados")}</span><span><History size={16} /> {counted(run.changed_adjustments, "reajuste incluído ou alterado", "reajustes incluídos ou alterados")}</span>{run.warning_codes > 0 && <span className="sync-warning-text">{counted(run.warning_codes, "código com avisos", "códigos com avisos")} de campos preservados</span>}</div>
        </section>
        <section className="sync-panel sync-results">
          <div className="sync-action-row"><div><h3>Resultados por código</h3><p>Abra uma empresa para conferir os dados anteriores e os novos valores.</p></div><button className="sync-button" disabled={busy || running || !(run.failed + run.local_not_found)} onClick={() => void start({ mode: "retry", source_run_id: run.id })}><RotateCcw size={16} /> Reprocessar falhas</button></div>
          <div className="sync-result-head"><span>Código / Empresa</span><span>Resultado</span><span>Alterações</span><span /></div>
          {data.results?.items.map((item) => <Fragment key={item.id}><div className="sync-result-row"><div><strong>{item.codigo} · {item.company_name ?? "Sem cadastro local"}</strong><small>{counted(item.company_count, "cadastro vinculado", "cadastros vinculados")}</small></div><span className={`sync-badge ${badgeClass(item.status)}`}>{statusLabels[item.status]}</span><span className="sync-row-summary">{item.error_message ?? (item.updated_companies || item.changed_adjustments ? `${counted(item.updated_companies, "cadastro", "cadastros")} · ${counted(item.changed_adjustments, "reajuste", "reajustes")}` : item.status === "no_changes" ? "Nenhuma alteração aplicada" : "Aguardando resultado")}{item.warning_count > 0 && <small className="sync-warning-text">{counted(item.warning_count, "aviso", "avisos")} · veja os detalhes</small>}</span><button className="sync-text-button" disabled={item.status === "pending" || item.status === "processing"} aria-expanded={detailId === item.id} onClick={() => setDetailId(detailId === item.id ? null : item.id)}>Ver detalhes</button></div>{detailId === item.id && <SyncResultDetails item={item} onClose={() => setDetailId(null)} />}</Fragment>)}
          {data.results && data.results.total > 20 && <Pagination page={page} total={data.results.total} onPage={(next) => { setPage(next); setDetailId(null); }} />}
        </section>
      </>}
    </div>}
  </div>;
}

function SyncRules() {
  const rules = [
    ["Dados compartilhados pelo código", "CNPJ, grupo, observação comercial, corte, vencimento, valor cadastral e situação.", true],
    ["Vidas Qtde.", "Total de associados (AssociadoTotal), seguindo a mesma referência do KPI.", true],
    ["Histórico de reajustes", "Planos 2, 18, 19 e 20. Novos registros e alterações, compartilhados entre matriz e filiais.", true],
    ["Nome e endereço de cadastro único", "Empresa, endereço, complemento, bairro, cidade, UF e CEP do ERP, quando o código possui um único cadastro ativo sem identificação de filial.", true],
    ["Identificação e endereço das unidades", "Em códigos compartilhados e filiais, cada cadastro mantém seu nome, nome fantasia, observação, endereço, complemento, bairro, cidade, UF e CEP, inclusive com Obs vazia.", false],
    ["Informações operacionais", "Pessoa, contato, observação da filial, perfil, regras, responsáveis e histórico de visitas. Categoria continua seguindo o KPI.", false],
  ] as const;
  return <div className="sync-stack"><section className="sync-panel sync-stack"><div><h3>O que será atualizado</h3><p>Regras para empresas e filiais com o mesmo código ERP.</p></div>{rules.map(([title, description, update]) => <div className="sync-rule-row" key={title}>{update ? <RefreshCw size={19} /> : <ShieldCheck size={19} />}<div><strong>{title}</strong><p>{description}</p></div><span className={`sync-badge ${update ? "sync-success" : "sync-neutral"}`}>{update ? "Atualizar" : "Preservar"}</span></div>)}</section><section className="sync-panel"><h3>Somente mudanças reais</h3><p>Dados iguais permanecem como estão. Campos ausentes ou vazios são preservados e informados nos detalhes. Respostas inválidas e falhas aparecem no relatório. Reajustes ausentes na resposta não são excluídos.</p><p>A execução considera os cadastros ativos no momento do início. Códigos sem cadastro local não criam empresas. Cadastros sem código ficam fora da sincronização.</p><p>Se o servidor reiniciar, os códigos ainda não iniciados continuam. Um código interrompido é registrado como falha e pode ser reprocessado pelo administrador.</p></section></div>;
}
