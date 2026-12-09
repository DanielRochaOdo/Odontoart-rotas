import { useEffect, useMemo, useState } from "react";
import { fetchSupervisores } from "../lib/agendaApi";
import { fetchClienteHistory } from "../lib/clientesApi";
import { formatDateBr, formatDateTimeBr } from "../lib/dateFormat";
import { normalizeSearchText } from "../lib/textNormalize";
import type { ClienteHistoryRow, ClienteRow } from "../types/clientes";

type Props = {
  empresa: Pick<ClienteRow, "id">;
  formatPerfil: (value: string | null) => string;
};

export default function EmpresaVisitHistory({ empresa, formatPerfil }: Props) {
  const [supervisor, setSupervisor] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({ empresa, attempt }), [empresa, attempt]);
  const [response, setResponse] = useState<{
    request: typeof request;
    history: ClienteHistoryRow[];
    supervisors: string[];
    error: string | null;
  } | null>(null);

  useEffect(() => {
    let active = true;
    void Promise.all([fetchClienteHistory(request.empresa), fetchSupervisores()])
      .then(([history, profiles]) => {
        if (!active) return;
        const names = new Map<string, string>();
        for (const name of [...profiles.map(profile => profile.display_name), ...history.map(visit => visit.supervisor)]) {
          if (name?.trim()) names.set(normalizeSearchText(name), name.trim());
        }
        setResponse({
          request, history,
          supervisors: [...names.values()].sort((a, b) => a.localeCompare(b, "pt-BR")),
          error: null,
        });
      })
      .catch(cause => {
        if (!active) return;
        console.error("Erro ao carregar histórico de visitas", { empresaId: request.empresa.id, cause });
        setResponse({
          request, history: [], supervisors: [],
          error: cause instanceof Error ? cause.message : String(cause),
        });
      });
    return () => { active = false; };
  }, [request]);

  const current = response?.request === request ? response : null;
  const invalidPeriod = Boolean(dateFrom && dateTo && dateFrom > dateTo);
  const filteredHistory = current?.history.filter(visit => {
    if (supervisor && normalizeSearchText(visit.supervisor) !== supervisor) return false;
    if (!dateFrom && !dateTo) return true;
    // The API serializes the PostgreSQL visit_date (date) as YYYY-MM-DD.
    if (!visit.visit_date) return false;
    return (!dateFrom || visit.visit_date >= dateFrom) && (!dateTo || visit.visit_date <= dateTo);
  }) ?? [];

  return (
    <section aria-label="Histórico de visitas" className="mt-8 border-t border-mist/40 pt-4">
      <h4 className="font-display text-lg text-ink">Histórico de visitas</h4>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-ink/70">
          Supervisor
          <select
            value={supervisor}
            onChange={event => setSupervisor(event.target.value)}
            disabled={!current || Boolean(current.error)}
            className="max-w-full rounded-lg border border-sea/20 bg-white px-2 py-1 text-xs text-ink outline-none focus:border-sea"
          >
            <option value="">Todos</option>
            {current?.supervisors.map(name => (
              <option key={normalizeSearchText(name)} value={normalizeSearchText(name)}>{name}</option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-ink/70">
          De
          <input
            type="date" value={dateFrom}
            onChange={event => setDateFrom(event.target.value)}
            className="rounded-lg border border-sea/20 bg-white px-2 py-1 text-xs text-ink outline-none focus:border-sea"
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-ink/70">
          Até
          <input
            type="date" value={dateTo}
            onChange={event => setDateTo(event.target.value)}
            className="rounded-lg border border-sea/20 bg-white px-2 py-1 text-xs text-ink outline-none focus:border-sea"
          />
        </label>
      </div>
      {!current ? (
        <p role="status" className="mt-3 text-sm text-ink/60">Carregando histórico...</p>
      ) : current.error !== null ? (
        <div role="alert" className="mt-3 rounded-xl border border-red-200 bg-red-50/40 p-3 text-sm text-red-600">
          <p>Não foi possível carregar o histórico de visitas: {current.error}</p>
          <button type="button" onClick={() => setAttempt(value => value + 1)} className="mt-2 rounded-lg border border-red-300 px-3 py-2 text-xs font-semibold">
            Tentar novamente
          </button>
        </div>
      ) : invalidPeriod ? (
        <p role="alert" className="mt-3 text-sm text-red-600">A data inicial deve ser anterior ou igual à data final.</p>
      ) : filteredHistory.length === 0 ? (
        <p className="mt-3 text-sm text-ink/60">
          {current.history.length === 0 ? "Nenhum histórico de visitas para esta empresa." : "Nenhuma visita encontrada para os filtros selecionados."}
        </p>
      ) : (
        <div className="mt-3 space-y-2">
          {filteredHistory.map(visit => (
            <article key={visit.id} className="rounded-xl border border-sea/15 bg-white/90 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="min-w-0 break-words font-semibold text-ink">
                  {visit.assigned_to_name ?? visit.assigned_to_user_id ?? "Sem vendedor"}
                </span>
                <span className="text-xs text-ink/60">{formatDateBr(visit.visit_date)}</span>
              </div>
              {visit.supervisor && <div className="mt-1 text-xs text-ink/60">Supervisor: {visit.supervisor}</div>}
              <div className="mt-1 text-xs text-ink/60">
                {visit.situacao ? `Situação: ${visit.situacao}` : "Situação não informada"}
              </div>
              {(visit.perfil_visita || visit.perfil_visita_opcoes) && (
                <div className="mt-1 text-xs text-ink/60">Perfil: {formatPerfil(visit.perfil_visita ?? visit.perfil_visita_opcoes)}</div>
              )}
              {visit.completed_at && (
                <div className="mt-1 text-xs text-ink/60">
                  Concluída em {formatDateTimeBr(visit.completed_at)}
                  {typeof visit.completed_vidas === "number" ? ` • Vidas: ${visit.completed_vidas}` : ""}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
