import { useEffect, useState } from "react";
import { getSyncItemDetails, type SyncItem, type SyncItemDetails } from "../lib/erpSyncApi";
import { ODONTOART_PLANOS, type OdontoartPlanoCodigo } from "../lib/odontoartEmpresaApi";

const fieldNames: Record<string, string> = { empresa: "Empresa", cnpj: "CNPJ", grupo: "Grupo", obs_comercial: "Observação comercial", corte: "Corte", venc: "Vencimento", valor: "Valor", vidas_qtde: "Vidas Qtde.", situacao: "Situação", cidade: "Cidade", uf: "UF", endereco: "Endereço", complemento: "Complemento", bairro: "Bairro", cep: "CEP" };
const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const number = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 4 });
const displayValue = (value: string | number | null, field: string) => value === null ? "Vazio" : field === "valor" && typeof value === "number" ? currency.format(value) : String(value);

export default function SyncResultDetails({ item, onClose }: { item: SyncItem; onClose: () => void }) {
  const [state, setState] = useState<{ data: SyncItemDetails | null; message: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [tab, setTab] = useState<"data" | "history">("data");
  const [plan, setPlan] = useState<OdontoartPlanoCodigo>(2);
  useEffect(() => {
    let active = true;
    void getSyncItemDetails(item.run_id, item.id).then(({ item: result }) => {
      if (active) { setState({ data: result.details, message: result.error_message }); setError(null); }
    }).catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; };
  }, [item.run_id, item.id, retry]);
  const data = state?.data;
  return <section className="sync-detail" aria-label={`Detalhes do código ${item.codigo}`}>
    <div className="sync-action-row"><div><h3>O que mudou no código {item.codigo}</h3><p>Endereços e informações operacionais das filiais preservados.</p></div><button className="sync-text-button" onClick={onClose}>Fechar detalhes</button></div>
    {error ? <div className="sync-error" role="alert">{error} <button className="sync-text-button" onClick={() => setRetry((value) => value + 1)}>Tentar novamente</button></div> : !state ? <p role="status">Carregando detalhes...</p> : <>
      {state.message && <p className="sync-error">{state.message}</p>}
      {data && <>
        <div className="sync-detail-tabs" aria-label="Detalhes da atualização">
          <button aria-pressed={tab === "data"} onClick={() => setTab("data")}>Dados cadastrais</button>
          <button aria-pressed={tab === "history"} onClick={() => setTab("history")}>Histórico de reajustes</button>
        </div>
        {tab === "data" ? <div className="sync-stack">{data.companies.map((company, index) => <div key={company.id}>
          <strong>{company.is_branch ? "Filial" : "Matriz"} {index + 1} · {company.name ?? "Sem nome"}</strong>
          {!company.changes.length ? <p>Nenhuma alteração cadastral.</p> : <div className="sync-change-table" role="table" aria-label="Alterações cadastrais">
            <div role="row" className="sync-change-row sync-muted"><span role="columnheader">Campo</span><span role="columnheader">Antes</span><span role="columnheader">Depois</span></div>
            {company.changes.map((change) => <div className="sync-change-row" role="row" key={change.field}><strong role="cell">{fieldNames[change.field] ?? change.field}</strong><span role="cell">{displayValue(change.before, change.field)}</span><strong role="cell">{displayValue(change.after, change.field)}</strong></div>)}
          </div>}
        </div>)}</div> : <>
          <div className="sync-plan-tabs" aria-label="Planos do histórico">{ODONTOART_PLANOS.map((entry) => <button key={entry.codigo} aria-pressed={plan === entry.codigo} onClick={() => setPlan(entry.codigo)}>Plano {entry.codigo}</button>)}</div>
          <strong>{ODONTOART_PLANOS.find((entry) => entry.codigo === plan)!.nome}</strong>
          {data.history.filter((row) => row.planoCodigo === plan).map((row) => {
            const change = data.history_changes.find((entry) => entry.after.planoCodigo === row.planoCodigo && entry.after.id === row.id);
            return <article key={`${row.planoCodigo}-${row.id}`} className="sync-adjustment">
              <div className="sync-action-row"><strong>{row.data.split("-").reverse().join("/")}</strong><span>{number.format(row.percentual)}%</span><span className={`sync-badge ${change ? "sync-success" : "sync-neutral"}`}>{change ? change.before ? "Alterado nesta execução" : "Incluído nesta execução" : "Sem alteração"}</span></div>
              <div className="sync-adjustment-values"><div><span>Valor anterior ao reajuste</span><strong>{currency.format(row.valorAnterior)}</strong></div><div><span>Valor após o reajuste</span><strong>{currency.format(row.valorAtual)}</strong></div></div>
              {change?.before && <p className="sync-muted">Antes da sincronização: {change.before.data.split("-").reverse().join("/")} · {number.format(change.before.percentual)}% · {currency.format(change.before.valorAnterior)} → {currency.format(change.before.valorAtual)}</p>}
            </article>;
          })}
          {!data.history.some((row) => row.planoCodigo === plan) && <p>Nenhum reajuste registrado para este plano.</p>}
          <p className="sync-muted">Histórico compartilhado pela matriz e filiais, do mais recente ao mais antigo. Valores registrados ao concluir esta execução.</p>
        </>}
        {data.warnings.length > 0 && <div className="sync-warning-note"><strong>Informações preservadas</strong>{data.warnings.map((warning) => <p key={warning}>{warning}</p>)}</div>}
      </>}
    </>}
  </section>;
}
