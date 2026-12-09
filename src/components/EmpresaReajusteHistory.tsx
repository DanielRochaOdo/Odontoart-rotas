import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { History, LoaderCircle, X } from "lucide-react";
import {
  extractOdontoartHistoricoReajustes,
  fetchEmpresaByEmpresaId,
  ODONTOART_PLANOS,
  type OdontoartPlanoCodigo,
  type OdontoartReajuste,
} from "../lib/odontoartEmpresaApi";
import "./empresa-reajuste-history.css";

type Props = {
  codigo: string | null | undefined;
  empresa: string | null | undefined;
  compact?: boolean;
};

type HistoryState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; registros: OdontoartReajuste[] };

const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const percent = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const formatDate = (iso: string) => iso.split("-").reverse().join("/");

function ReajusteHistoryDialog({ codigo, empresa, onClose }: Props & { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [state, setState] = useState<HistoryState>({ status: "loading" });
  const [activePlano, setActivePlano] = useState<OdontoartPlanoCodigo>(2);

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
    const load = async () => {
      try {
        const empresaCodigo = codigo?.trim();
        if (!empresaCodigo) throw new Error("Informe o código da empresa para consultar o histórico de reajustes.");
        const company = await fetchEmpresaByEmpresaId(empresaCodigo);
        if (!company) throw new Error(`Empresa ${empresaCodigo} não encontrada no ERP.`);
        const registros = extractOdontoartHistoricoReajustes(company);
        if (!active) return;
        setState({ status: "ready", registros });
        const firstWithHistory = ODONTOART_PLANOS.find((plano) => registros.some((row) => row.planoCodigo === plano.codigo));
        if (firstWithHistory) setActivePlano(firstWithHistory.codigo);
      } catch (error) {
        console.error("ERP_REAJUSTE_HISTORY_ERROR", { codigo, error });
        if (active) setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
      }
    };
    void load();
    return () => { active = false; };
  }, [codigo]);

  const plano = ODONTOART_PLANOS.find((item) => item.codigo === activePlano)!;
  const rows = state.status === "ready" ? state.registros.filter((row) => row.planoCodigo === activePlano) : [];

  return createPortal(
    <dialog
      ref={dialogRef}
      className="erp-reajuste-dialog"
      aria-labelledby={`${id}-title`}
      onClose={() => { if (!dialogRef.current?.open) onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) dialogRef.current?.close(); }}
    >
      <div className="erp-reajuste-content">
        <header className="erp-reajuste-header">
          <div>
            <h3 id={`${id}-title`}><History size={20} aria-hidden="true" /> Histórico de reajustes</h3>
            <p>{empresa?.trim() || "Empresa"} · Código {codigo?.trim() || "não informado"}</p>
          </div>
          <button type="button" className="erp-reajuste-close" onClick={() => dialogRef.current?.close()} aria-label="Fechar histórico de reajustes">
            <X size={20} aria-hidden="true" />
          </button>
        </header>

        {state.status === "loading" ? (
          <p className="erp-reajuste-message" role="status"><LoaderCircle size={18} className="animate-spin" /> Consultando histórico no ERP...</p>
        ) : state.status === "error" ? (
          <p className="erp-reajuste-message erp-reajuste-error" role="alert">{state.message}</p>
        ) : (
          <>
            <div role="tablist" aria-label="Planos do histórico de reajustes" className="erp-reajuste-tabs">
              {ODONTOART_PLANOS.map((item, index) => (
                <button
                  type="button"
                  role="tab"
                  key={item.codigo}
                  id={`${id}-tab-${item.codigo}`}
                  aria-controls={`${id}-panel`}
                  aria-selected={activePlano === item.codigo}
                  tabIndex={activePlano === item.codigo ? 0 : -1}
                  onClick={() => setActivePlano(item.codigo)}
                  onKeyDown={(event) => {
                    let nextIndex: number;
                    if (event.key === "ArrowRight") nextIndex = (index + 1) % ODONTOART_PLANOS.length;
                    else if (event.key === "ArrowLeft") nextIndex = (index + ODONTOART_PLANOS.length - 1) % ODONTOART_PLANOS.length;
                    else if (event.key === "Home") nextIndex = 0;
                    else if (event.key === "End") nextIndex = ODONTOART_PLANOS.length - 1;
                    else return;
                    event.preventDefault();
                    const next = ODONTOART_PLANOS[nextIndex];
                    setActivePlano(next.codigo);
                    document.getElementById(`${id}-tab-${next.codigo}`)?.focus();
                  }}
                >
                  Plano {item.codigo}
                  <span>{state.registros.filter((row) => row.planoCodigo === item.codigo).length} registro(s)</span>
                </button>
              ))}
            </div>
            <section key={activePlano} id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab-${activePlano}`} tabIndex={0} className="erp-reajuste-panel">
              <div className="erp-reajuste-plan-heading">
                <h4>{plano.nome}</h4>
                <p>Do mais recente ao mais antigo</p>
              </div>
              {rows.length === 0 ? (
                <p className="erp-reajuste-message">Nenhum histórico de reajuste informado pelo ERP para o plano {activePlano}.</p>
              ) : (
                <ol className="erp-reajuste-list">
                  {rows.map((row, index) => (
                    <li key={row.id} className={`erp-reajuste-entry${index === 0 ? " erp-reajuste-entry--latest" : ""}`}>
                      <div className="erp-reajuste-entry-heading">
                        <time dateTime={row.data}>{formatDate(row.data)}</time>
                        {index === 0 ? <span className="erp-reajuste-badge">Mais recente</span> : null}
                        <span className="erp-reajuste-percent">{percent.format(row.percentual)}% <small>de reajuste</small></span>
                      </div>
                      <dl className="erp-reajuste-values">
                        <div><dt>Valor anterior</dt><dd>{currency.format(row.valorAnterior)}</dd></div>
                        <div><dt>{index === 0 ? "Valor atual" : "Após o reajuste"}</dt><dd>{currency.format(row.valorAtual)}</dd></div>
                      </dl>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </>
        )}
      </div>
    </dialog>,
    document.body,
  );
}

export default function EmpresaReajusteHistory({ codigo, empresa, compact = false }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`erp-reajuste-trigger${compact ? " erp-reajuste-trigger--compact" : ""}`}
        title="Ver histórico de reajustes por plano"
        aria-label="Ver histórico de reajustes por plano"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      ><History size={16} aria-hidden="true" /></button>
      {open ? <ReajusteHistoryDialog key={codigo} codigo={codigo} empresa={empresa} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
