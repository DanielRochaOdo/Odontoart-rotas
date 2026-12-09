import { hasSupervisorAccess } from "../types/roles";
import { useEffect, useMemo, useState } from "react";
import { ExternalLink, Plus, Trash } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import {
  createRoute,
  createRouteStop,
  deleteRoute,
  deleteRouteStop,
  fetchRouteOptions,
  fetchProfiles,
  fetchRouteStops,
  fetchRoutes,
  type EmpresaLookupRow,
} from "../lib/routesApi";
import { onProfilesUpdated } from "../lib/profileEvents";
import type { Route, RouteStop } from "../types/routes";
import { formatDateBr } from "../lib/dateFormat";

const buildStopAddress = (stop: RouteStop) => {
  const cliente = stop.cliente;
  if (!cliente) return "";
  return [cliente.endereco, cliente.complemento, cliente.bairro, cliente.cidade, cliente.uf]
    .filter(Boolean)
    .join(", ");
};

const googleMapsUrl = (address: string) =>
  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;

const wazeUrl = (address: string) =>
  `https://waze.com/ul?q=${encodeURIComponent(address)}`;

export default function Routes() {
  const { role } = useAuth();
  const [routes, setRoutes] = useState<Route[]>([]);
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null);
  const [stops, setStops] = useState<RouteStop[]>([]);
  const [profiles, setProfiles] = useState<
    { user_id: string; display_name: string | null; role: string }[]
  >([]);
  const [empresaOptions, setEmpresaOptions] = useState<EmpresaLookupRow[]>([]);
  const [empresaOptionsTotal, setEmpresaOptionsTotal] = useState(0);
  const [empresaQuery, setEmpresaQuery] = useState("");
  const [loadingStops, setLoadingStops] = useState(false);
  const [loadingEmpresaOptions, setLoadingEmpresaOptions] = useState(false);
  const [routesError, setRoutesError] = useState<string | null>(null);
  const [lookupsError, setLookupsError] = useState<string | null>(null);
  const [empresaOptionsError, setEmpresaOptionsError] = useState<string | null>(null);
  const [stopsError, setStopsError] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [creatingRoute, setCreatingRoute] = useState(false);
  const [newRoute, setNewRoute] = useState({ name: "", date: "", assigned_to_user_id: "" });
  const [newStop, setNewStop] = useState({ cliente_id: "", stop_order: "", notes: "" });

  const canEdit = hasSupervisorAccess(role) || role === "ASSISTENTE";

  useEffect(() => {
    if (!canEdit) {
      setRoutes([]);
      return;
    }
    let active = true;
    const loadRoutes = async () => {
      setRoutesError(null);
      const data = await fetchRoutes();
      if (!active) return;
      setRoutes(data);
      setSelectedRouteId((prev) =>
        prev && data.some((route) => route.id === prev) ? prev : data[0]?.id ?? null,
      );
    };

    void loadRoutes().catch((error: unknown) => {
      if (!active) return;
      setRoutes([]);
      setSelectedRouteId(null);
      setRoutesError(error instanceof Error ? error.message : String(error));
    });
    return () => {
      active = false;
    };
  }, [canEdit]);

  useEffect(() => {
    if (!canEdit) return;
    let active = true;
    const loadLookups = async () => {
      setLookupsError(null);
      try {
        const profilesData = await fetchProfiles();
        if (!active) return;
        setProfiles(profilesData);
      } catch (error) {
        if (!active) return;
        setProfiles([]);
        setLookupsError(error instanceof Error ? error.message : String(error));
      }
    };

    void loadLookups();
    const unsubscribe = onProfilesUpdated(loadLookups);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [canEdit]);

  useEffect(() => {
    if (!canEdit) return;
    let active = true;
    setLoadingEmpresaOptions(true);
    setEmpresaOptionsError(null);
    const timer = window.setTimeout(() => {
      fetchRouteOptions(empresaQuery)
        .then((result) => {
          if (!active) return;
          setEmpresaOptions(result.data);
          setEmpresaOptionsTotal(result.total);
        })
        .catch((error: unknown) => {
          if (!active) return;
          setEmpresaOptions([]);
          setEmpresaOptionsTotal(0);
          setEmpresaOptionsError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (active) setLoadingEmpresaOptions(false);
        });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [canEdit, empresaQuery]);

  useEffect(() => {
    if (!selectedRouteId || !canEdit) {
      setStops([]);
      return;
    }
    setLoadingStops(true);
    setStopsError(null);
    fetchRouteStops(selectedRouteId)
      .then((data) => setStops(data))
      .catch((error: unknown) => {
        setStops([]);
        setStopsError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setLoadingStops(false));
  }, [selectedRouteId, canEdit]);

  const selectedRoute = useMemo(
    () => routes.find((route) => route.id === selectedRouteId) ?? null,
    [routes, selectedRouteId],
  );

  if (!canEdit) {
    return (
      <div className="rounded-2xl border border-sea/20 bg-sand/30 p-6 text-sm text-ink/70">
        Este modulo e restrito a supervisao e assistencia.
      </div>
    );
  }

  const handleCreateRoute = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!newRoute.name.trim()) return;
    setCreatingRoute(true);
    setOperationError(null);
    try {
      const created = await createRoute({
        name: newRoute.name.trim(),
        date: newRoute.date || undefined,
        assigned_to_user_id: newRoute.assigned_to_user_id || undefined,
      });
      setRoutes((prev) => [created, ...prev]);
      setSelectedRouteId(created.id);
      setNewRoute({ name: "", date: "", assigned_to_user_id: "" });
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : String(error));
    } finally {
      setCreatingRoute(false);
    }
  };

  const handleDeleteRoute = async (routeId: string) => {
    setOperationError(null);
    try {
      await deleteRoute(routeId);
      setRoutes((prev) => prev.filter((route) => route.id !== routeId));
      if (selectedRouteId === routeId) setSelectedRouteId(null);
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleAddStop = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedRouteId) return;
    const stopOrderValue = newStop.stop_order ? Number(newStop.stop_order) : stops.length + 1;
    setOperationError(null);
    try {
      const created = await createRouteStop({
        route_id: selectedRouteId,
        cliente_id: newStop.cliente_id || undefined,
        stop_order: stopOrderValue,
        notes: newStop.notes || undefined,
      });
      setStops((prev) => [...prev, created].sort((a, b) => (a.stop_order ?? 0) - (b.stop_order ?? 0)));
      setNewStop({ cliente_id: "", stop_order: "", notes: "" });
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleDeleteStop = async (stopId: string) => {
    setOperationError(null);
    try {
      await deleteRouteStop(stopId);
      setStops((prev) => prev.filter((stop) => stop.id !== stopId));
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl text-ink">Rotas</h2>
          <p className="mt-2 text-sm text-ink/60">Gestao de rotas e paradas comerciais.</p>
        </div>
      </header>

      {routesError || lookupsError || empresaOptionsError || stopsError || operationError ? (
        <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {[routesError, lookupsError, empresaOptionsError, stopsError, operationError].filter(Boolean).join("; ")}
        </div>
      ) : null}

      <form
        onSubmit={handleCreateRoute}
        className="grid gap-4 rounded-2xl border border-sea/20 bg-sand/30 p-4 md:grid-cols-4"
      >
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink/70">
          Nome da rota
          <input
            value={newRoute.name}
            onChange={(event) => setNewRoute((prev) => ({ ...prev, name: event.target.value }))}
            className="rounded-lg border border-sea/20 bg-white/90 px-3 py-2 text-sm text-ink outline-none focus:border-sea"
            placeholder="Rota Centro"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink/70">
          Data
          <input
            type="date"
            value={newRoute.date}
            onChange={(event) => setNewRoute((prev) => ({ ...prev, date: event.target.value }))}
            className="rounded-lg border border-sea/20 bg-white/90 px-3 py-2 text-sm text-ink outline-none focus:border-sea"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink/70">
          Atribuir para
          <select
            value={newRoute.assigned_to_user_id}
            onChange={(event) =>
              setNewRoute((prev) => ({ ...prev, assigned_to_user_id: event.target.value }))
            }
            className="rounded-lg border border-sea/20 bg-white/90 px-3 py-2 text-sm text-ink outline-none focus:border-sea"
          >
            <option value="">Sem atribuicao</option>
            {profiles.map((profile) => (
              <option key={profile.user_id} value={profile.user_id}>
                {profile.display_name ?? profile.user_id}
              </option>
            ))}
          </select>
        </label>
        <div className="flex items-end">
          <button
            type="submit"
            disabled={creatingRoute}
            className="inline-flex items-center gap-2 rounded-lg bg-sea px-4 py-2 text-sm font-semibold text-white shadow-md hover:bg-seaLight disabled:opacity-70"
          >
            <Plus size={16} />
            {creatingRoute ? "Criando" : "Criar rota"}
          </button>
        </div>
      </form>

      <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
        <aside className="space-y-3">
          {routes.map((route) => (
            <div
              key={route.id}
              className={`w-full rounded-2xl border px-4 py-3 text-left text-sm transition ${
                selectedRouteId === route.id
                  ? "border-sea bg-sea/10"
                  : "border-sea/20 bg-white/90 hover:border-sea/50"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedRouteId(route.id)}
                  className="min-w-0 flex-1 text-left font-semibold text-ink"
                >
                  <span className="block break-words">{route.name}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteRoute(route.id)}
                  aria-label={`Excluir rota ${route.name}`}
                  title="Excluir rota"
                  className="shrink-0 rounded p-1 text-red-500 hover:bg-red-50"
                >
                  <Trash size={14} />
                </button>
              </div>
              <p className="text-xs text-ink/60">{formatDateBr(route.date, "Sem data")}</p>
              <p className="text-xs text-ink/60">
                {"Respons\u00e1vel: "}{route.assigned_to_name ?? (route.assigned_to_user_id ? `usu\u00e1rio ${route.assigned_to_user_id}` : "n\u00e3o atribu\u00eddo")}
              </p>
            </div>
          ))}
        </aside>

        <section className="space-y-4 rounded-2xl border border-sea/15 bg-white/90 p-4">
          {!selectedRoute ? (
            <p className="text-sm text-ink/60">Selecione uma rota para ver os detalhes.</p>
          ) : (
            <>
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="font-display text-xl text-ink">{selectedRoute.name}</h3>
                  <p className="text-sm text-ink/60">{formatDateBr(selectedRoute.date, "Sem data")}</p>
                  <p className="text-sm text-ink/60">
                    {"Respons\u00e1vel: "}{selectedRoute.assigned_to_name ?? (selectedRoute.assigned_to_user_id ? `usu\u00e1rio ${selectedRoute.assigned_to_user_id}` : "n\u00e3o atribu\u00eddo")}
                  </p>
                </div>
              </div>

              <form
                onSubmit={handleAddStop}
                className="grid gap-3 rounded-2xl border border-sea/20 bg-sand/20 p-3 md:grid-cols-4"
              >
                <label className="flex flex-col gap-1 text-xs font-semibold text-ink/70 md:col-span-2">
                  Empresa
                  <input
                    type="search"
                    value={empresaQuery}
                    onChange={(event) => setEmpresaQuery(event.target.value)}
                    className="rounded-lg border border-sea/20 bg-white/90 px-2 py-2 text-sm text-ink outline-none focus:border-sea"
                    placeholder="Buscar código, empresa, fantasia ou cidade"
                  />
                  <select
                    value={newStop.cliente_id}
                    onChange={(event) => setNewStop((prev) => ({ ...prev, cliente_id: event.target.value }))}
                    className="rounded-lg border border-sea/20 bg-white/90 px-2 py-2 text-sm text-ink outline-none focus:border-sea"
                  >
                    <option value="">Selecione</option>
                    {empresaOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.empresa ?? "Sem nome"} - {option.cidade ?? ""} {option.uf ?? ""}
                      </option>
                    ))}
                  </select>
                  <span className="text-[11px] font-normal text-ink/60">
                    {loadingEmpresaOptions ? "Buscando empresas..." : `${empresaOptions.length} exibidas de ${empresaOptionsTotal}`}
                  </span>
                </label>
                <label className="flex flex-col gap-1 text-xs font-semibold text-ink/70">
                  Ordem
                  <input
                    value={newStop.stop_order}
                    onChange={(event) => setNewStop((prev) => ({ ...prev, stop_order: event.target.value }))}
                    className="rounded-lg border border-sea/20 bg-white/90 px-2 py-2 text-sm text-ink outline-none focus:border-sea"
                    placeholder={(stops.length + 1).toString()}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs font-semibold text-ink/70">
                  Observacao
                  <input
                    value={newStop.notes}
                    onChange={(event) => setNewStop((prev) => ({ ...prev, notes: event.target.value }))}
                    className="rounded-lg border border-sea/20 bg-white/90 px-2 py-2 text-sm text-ink outline-none focus:border-sea"
                  />
                </label>
                <div className="flex items-end">
                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 rounded-lg bg-sea px-3 py-2 text-xs font-semibold text-white hover:bg-seaLight"
                  >
                    <Plus size={14} />
                    Adicionar parada
                  </button>
                </div>
              </form>

              {loadingStops ? (
                <p className="text-sm text-ink/60">Carregando paradas...</p>
              ) : stops.length === 0 ? (
                <p className="text-sm text-ink/60">Nenhuma parada cadastrada.</p>
              ) : (
                <div className="space-y-3">
          {stops.map((stop) => {
                    const address = buildStopAddress(stop);
                    return (
                      <div key={stop.id} className="rounded-2xl border border-sea/15 bg-white/90 p-2.5">
                        <div className="flex min-w-0 items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="break-words text-[12px] font-semibold leading-tight text-ink">
                              {stop.cliente?.empresa ?? "Parada"}
                            </p>
                            <p className="break-words text-[11px] leading-tight text-ink/60">
                              {address || "Endereco nao informado"}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleDeleteStop(stop.id)}
                            className="text-xs text-red-500"
                          >
                            <Trash size={14} />
                          </button>
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink/60">
                          <span>Ordem: {stop.stop_order ?? "-"}</span>
                          {stop.notes ? <span>Obs: {stop.notes}</span> : null}
                        </div>
                        {address && (
                          <div className="mt-2 flex flex-wrap gap-2">
                            <a
                              href={googleMapsUrl(address)}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 rounded-lg border border-sea/30 bg-white/80 px-2 py-1 text-[11px] text-ink hover:border-sea hover:text-sea"
                            >
                              <ExternalLink size={12} />
                              Google Maps
                            </a>
                            <a
                              href={wazeUrl(address)}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 rounded-lg border border-sea/30 bg-white/80 px-2 py-1 text-[11px] text-ink hover:border-sea hover:text-sea"
                            >
                              <ExternalLink size={12} />
                              Waze
                            </a>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

