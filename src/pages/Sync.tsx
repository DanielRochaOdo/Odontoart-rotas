import { useEffect, useMemo, useState } from "react";
import * as XLSX from "xlsx";
import { LoaderCircle, UploadCloud } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { normalizeSearchText } from "../lib/textNormalize";
import "./settings-glass-v2.css";
import {
  executeErpSyncWave,
  lockErpSyncSection,
  previewErpSyncCodes,
  unlockErpSyncSection,
  type ErpSyncExecuteItem,
  type ErpSyncPreviewResult,
} from "../lib/erpSyncApi";

const ERP_SYNC_DEFAULT_WAVE_LIMIT = 20;
const ERP_SYNC_MAX_WAVE_LIMIT = 50;
const ERP_SYNC_PREVIEW_PAGE_SIZE = 10;

const normalizeSearch = normalizeSearchText;

const parseCodesFromText = (input: string) => {
  const tokens = input
    .split(/[\n,;]+/g)
    .map((item) => item.trim())
    .filter(Boolean);

  const deduped: string[] = [];
  const seen = new Set<string>();

  tokens.forEach((token) => {
    if (seen.has(token)) return;
    seen.add(token);
    deduped.push(token);
  });

  return deduped;
};

const sanitizeWaveLimit = (value: string, maxLimit = ERP_SYNC_MAX_WAVE_LIMIT) => {
  const digits = value.replace(/\D/g, "");
  if (!digits) return "";
  const numeric = Number(digits);
  if (!Number.isFinite(numeric)) return "";
  return String(Math.max(1, Math.min(maxLimit, Math.floor(numeric))));
};

const formatErpSyncValue = (value: string | number | null) => {
  if (value === null) return "(vazio)";
  return String(value);
};

const ERP_SYNC_STATUS_LABELS: Record<string, string> = {
  updated: "Atualizado",
  no_changes: "Sem alteração",
  local_not_found: "Não encontrado localmente",
  erp_not_found: "Não encontrado no ERP",
  no_mapped_fields: "Sem campos mapeados",
  failed: "Falha",
};

const ERP_SYNC_FIELD_LABELS: Record<string, string> = {
  codigo: "Código",
  cnpj: "CNPJ",
  empresa: "Empresa",
  grupo: "Grupo",
  obs_comercial: "Observação comercial",
  corte: "Corte",
  venc: "Vencimento",
  valor: "Valor",
  vidas_qtde: "Vidas Qtde",
  situacao: "Situação",
  cidade: "Cidade",
  uf: "UF",
  endereco: "Endereço",
  complemento: "Complemento",
  bairro: "Bairro",
  cep: "CEP",
};

const ERP_SYNC_SELECTABLE_FIELDS = [
  "cnpj",
  "empresa",
  "grupo",
  "obs_comercial",
  "corte",
  "venc",
  "valor",
  "vidas_qtde",
  "situacao",
  "cidade",
  "uf",
  "endereco",
  "complemento",
  "bairro",
  "cep",
] as const;

const formatErpSyncStatusLabel = (status: string) => ERP_SYNC_STATUS_LABELS[status] ?? status;
const formatErpSyncFieldLabel = (field: string) => ERP_SYNC_FIELD_LABELS[field] ?? field;
const formatErpSyncChangeSummary = (
  change: {
    field: string;
    from_values: Array<string | number | null>;
    to_value: string | number | null;
    changed_rows: number;
  },
  ) =>
  `${formatErpSyncFieldLabel(change.field)}: ${change.from_values
    .map((value) => formatErpSyncValue(value))
    .join(" / ")} -> ${formatErpSyncValue(change.to_value)} (${change.changed_rows})`;
const formatErpSyncBooleanLabel = (value: boolean) => (value ? "Sim" : "Nao");
const ERP_SYNC_FIELD_ORDER = [
  "cnpj",
  "empresa",
  "grupo",
  "obs_comercial",
  "corte",
  "venc",
  "valor",
  "situacao",
  "cidade",
  "uf",
  "endereco",
  "complemento",
  "bairro",
  "cep",
  "vidas_qtde",
];
const sortErpSyncFields = (fields: string[]) =>
  [...fields].sort((left, right) => {
    const leftIndex = ERP_SYNC_FIELD_ORDER.indexOf(left);
    const rightIndex = ERP_SYNC_FIELD_ORDER.indexOf(right);
    if (leftIndex === -1 && rightIndex === -1) return left.localeCompare(right);
    if (leftIndex === -1) return 1;
    if (rightIndex === -1) return -1;
    return leftIndex - rightIndex;
  });

const renderErpSyncFieldCard = (
  resultCode: string,
  fieldName: string,
  fieldDetail: {
    field: string;
    from_values: Array<string | number | null>;
    to_value: string | number | null;
    changed: boolean;
    changed_rows: number;
  } | null,
) => {
  const changed = fieldDetail?.changed ?? false;
  const fromValues = fieldDetail?.from_values ?? [];
  const toValue = fieldDetail?.to_value ?? null;

  return (
    <div
      key={`${resultCode}-${fieldName}`}
      className={[
        "rounded-lg border px-3 py-2 text-[11px] transition-colors",
        changed
          ? "border-emerald-400 bg-emerald-50 text-emerald-950 dark:border-emerald-500/60 dark:bg-emerald-950/35 dark:text-emerald-50"
          : "border-sea/15 bg-sand/20 text-ink/70 dark:border-sea/30 dark:bg-slate-900/60 dark:text-slate-200",
      ].join(" ")}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="font-semibold text-ink dark:text-slate-100">{formatErpSyncFieldLabel(fieldName)}</p>
        <span className="rounded-full bg-white/80 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-ink/70 dark:bg-slate-800 dark:text-slate-200">
          Atualizado: {formatErpSyncBooleanLabel(changed)}
        </span>
      </div>
      <p className="mt-1">
        Antes: {fromValues.length ? fromValues.map((value) => formatErpSyncValue(value)).join(" / ") : "-"}
      </p>
      <p>Depois: {formatErpSyncValue(toValue)}</p>
    </div>
  );
};

const parseCodesFromWorkbook = (workbook: XLSX.WorkBook) => {
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) return [] as string[];
  const worksheet = workbook.Sheets[firstSheetName];
  if (!worksheet) return [] as string[];

  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(worksheet, { defval: "" });
  if (!rows.length) return [] as string[];

  const firstRow = rows[0];
  const keys = Object.keys(firstRow ?? {});
  const normalizedKeyMap = new Map(keys.map((key) => [normalizeSearch(key), key]));
  const resolvedKey =
    normalizedKeyMap.get("codigo") ??
    normalizedKeyMap.get("cod_1") ??
    normalizedKeyMap.get("cod") ??
    keys[0];

  if (!resolvedKey) return [] as string[];

  return rows
    .map((row) => row[resolvedKey])
    .map((value) => (value === null || value === undefined ? "" : String(value).trim()))
    .filter(Boolean);
};

export default function Sync() {
  const { role, loading } = useAuth();
  if (loading) return <p className="p-6 text-ink">Carregando...</p>;
  if (role !== "ADMIN") return (
    <section className="glass-pane rounded-2xl p-4 md:p-6">
      <h2 className="font-display text-2xl text-ink">Sync</h2>
      <p className="mt-2 text-sm text-ink/70" role="alert">Acesso restrito ao administrador.</p>
    </section>
  );
  return <SyncContent />;
}

function SyncContent() {
  const [erpReleasePassword, setErpReleasePassword] = useState("");
  const [erpUnlockToken, setErpUnlockToken] = useState<string | null>(null);
  const [erpUnlockExpiresAt, setErpUnlockExpiresAt] = useState<string | null>(null);
  const [erpUnlockLoading, setErpUnlockLoading] = useState(false);
  const [erpUnlockError, setErpUnlockError] = useState<string | null>(null);
  const [erpCodesInput, setErpCodesInput] = useState("");
  const [erpCodesMessage, setErpCodesMessage] = useState<string | null>(null);
  const [erpPreview, setErpPreview] = useState<ErpSyncPreviewResult | null>(null);
  const [erpPreviewLoading, setErpPreviewLoading] = useState(false);
  const [erpWaveLimitInput, setErpWaveLimitInput] = useState(String(ERP_SYNC_DEFAULT_WAVE_LIMIT));
  const [erpSelectedField, setErpSelectedField] = useState<(typeof ERP_SYNC_SELECTABLE_FIELDS)[number]>("empresa");
  const [erpExecuteOffset, setErpExecuteOffset] = useState(0);
  const [erpPreviewPage, setErpPreviewPage] = useState(0);
  const [erpExecuteLoading, setErpExecuteLoading] = useState(false);
  const [erpLastWaveResults, setErpLastWaveResults] = useState<ErpSyncExecuteItem[]>([]);
  const [erpExecutionSummary, setErpExecutionSummary] = useState<{
    updated: number;
    no_changes: number;
    local_not_found: number;
    erp_not_found: number;
    no_mapped_fields: number;
    failed: number;
  } | null>(null);

  const erpNormalizedCodes = useMemo(() => parseCodesFromText(erpCodesInput), [erpCodesInput]);
  const erpCodesForExecution = erpPreview?.normalized_codes ?? erpNormalizedCodes;
  const erpHasUnlock = Boolean(erpUnlockToken);
  const erpRemainingCount = Math.max(0, erpCodesForExecution.length - erpExecuteOffset);
  const erpPreviewTotalPages = erpPreview ? Math.max(1, Math.ceil(erpPreview.items.length / ERP_SYNC_PREVIEW_PAGE_SIZE)) : 0;
  const erpWaveLimitSafe = Math.max(
    1,
    Math.min(
      Number.isFinite(Number(erpWaveLimitInput || ERP_SYNC_DEFAULT_WAVE_LIMIT))
        ? Math.floor(Number(erpWaveLimitInput || ERP_SYNC_DEFAULT_WAVE_LIMIT))
        : ERP_SYNC_DEFAULT_WAVE_LIMIT,
      ERP_SYNC_MAX_WAVE_LIMIT,
    ),
  );
  const erpExecutionProgress = erpCodesForExecution.length
    ? Math.min(100, Math.round((erpExecuteOffset / erpCodesForExecution.length) * 100))
    : 0;
  const erpCurrentWaveProgress = erpExecuteLoading
    ? Math.min(
        100,
        Math.round((Math.min(erpExecuteOffset + erpWaveLimitSafe, erpCodesForExecution.length) / Math.max(1, erpWaveLimitSafe)) * 100),
      )
    : 0;
  const erpPreviewItemsPage = useMemo(() => {
    if (!erpPreview) return [];
    const safePage = Math.min(Math.max(erpPreviewPage, 0), erpPreviewTotalPages - 1);
    const start = safePage * ERP_SYNC_PREVIEW_PAGE_SIZE;
    return erpPreview.items.slice(start, start + ERP_SYNC_PREVIEW_PAGE_SIZE);
  }, [erpPreview, erpPreviewPage, erpPreviewTotalPages]);

  useEffect(() => {
    if (!erpUnlockToken || !erpUnlockExpiresAt) return;

    const expiresAtMs = new Date(erpUnlockExpiresAt).getTime();
    if (!Number.isFinite(expiresAtMs)) return;

    const remainingMs = expiresAtMs - Date.now();
    if (remainingMs <= 0) {
      setErpUnlockToken(null);
      setErpUnlockExpiresAt(null);
      setErpUnlockError("Sessao de liberacao expirada. Desbloqueie novamente.");
      setErpPreview(null);
      setErpExecuteOffset(0);
      setErpLastWaveResults([]);
      setErpExecutionSummary(null);
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setErpUnlockToken(null);
      setErpUnlockExpiresAt(null);
      setErpUnlockError("Sessao de liberacao expirada. Desbloqueie novamente.");
      setErpPreview(null);
      setErpExecuteOffset(0);
      setErpLastWaveResults([]);
      setErpExecutionSummary(null);
    }, remainingMs + 250);

    return () => window.clearTimeout(timeoutId);
  }, [erpUnlockExpiresAt, erpUnlockToken]);

  const handleUnlockErpSection = async () => {
    const releasePassword = erpReleasePassword.trim();
    if (!releasePassword) {
      setErpUnlockError("Informe a senha de liberacao.");
      return;
    }

    setErpUnlockLoading(true);
    setErpUnlockError(null);
    try {
      const unlocked = await unlockErpSyncSection(releasePassword);
      setErpUnlockToken(unlocked.unlock_token);
      setErpUnlockExpiresAt(unlocked.expires_at);
      setErpReleasePassword("");
      setErpCodesMessage(null);
    } catch (err) {
      setErpUnlockError(err instanceof Error ? err.message : "Falha ao desbloquear sincronizacao ERP.");
    } finally {
      setErpUnlockLoading(false);
    }
  };

  const handleLockErpSection = async () => {
    if (!erpUnlockToken) return;
    setErpUnlockLoading(true);
    setErpUnlockError(null);
    try {
      await lockErpSyncSection(erpUnlockToken);
      setErpUnlockToken(null);
      setErpUnlockExpiresAt(null);
      setErpPreview(null);
      setErpExecuteOffset(0);
      setErpLastWaveResults([]);
      setErpExecutionSummary(null);
    } catch (err) {
      setErpUnlockError(err instanceof Error ? err.message : String(err));
    } finally {
      setErpUnlockLoading(false);
    }
  };

  const handleUploadErpCodes = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (!file) return;

    setErpCodesMessage(null);
    try {
      const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
      if (![ "csv", "xlsx", "xls" ].includes(extension)) {
        throw new Error("Arquivo invalido. Use CSV, XLSX ou XLS.");
      }
      const arrayBuffer = await file.arrayBuffer();
      const workbook = XLSX.read(arrayBuffer, { type: "array" });
      const fileCodes = parseCodesFromWorkbook(workbook);
      if (!fileCodes.length) {
        throw new Error("Nenhum codigo encontrado no arquivo.");
      }

      const mergedCodes = Array.from(new Set([...erpNormalizedCodes, ...fileCodes]));
      setErpCodesInput(mergedCodes.join("\n"));
      setErpPreview(null);
      setErpExecuteOffset(0);
      setErpLastWaveResults([]);
      setErpExecutionSummary(null);
      setErpCodesMessage(`${fileCodes.length} codigo(s) lido(s) do arquivo. Total atual: ${mergedCodes.length}.`);
    } catch (err) {
      setErpCodesMessage(err instanceof Error ? err.message : "Falha ao carregar arquivo.");
    }
  };

  const handlePreviewErpSync = async () => {
    if (!erpUnlockToken) {
      setErpUnlockError("Desbloqueie a secao para continuar.");
      return;
    }
    if (!erpNormalizedCodes.length) {
      setErpCodesMessage("Informe pelo menos um codigo para gerar preview.");
      return;
    }

    setErpPreviewLoading(true);
    setErpCodesMessage(null);
    try {
      const preview = await previewErpSyncCodes({
        unlockToken: erpUnlockToken,
        codes: erpNormalizedCodes,
        field: erpSelectedField,
      });
      setErpPreview(preview);
      setErpExecuteOffset(0);
      setErpPreviewPage(0);
      setErpLastWaveResults([]);
      setErpExecutionSummary(null);
      const recommendedWave = String(Math.min(preview.recommended_wave_limit, preview.max_wave_limit));
      setErpWaveLimitInput(recommendedWave);
    } catch (err) {
      setErpCodesMessage(err instanceof Error ? err.message : "Falha ao gerar preview.");
    } finally {
      setErpPreviewLoading(false);
    }
  };

  const handleExecuteErpWave = async () => {
    if (!erpUnlockToken) {
      setErpUnlockError("Desbloqueie a secao para continuar.");
      return;
    }
    if (!erpCodesForExecution.length) {
      setErpCodesMessage("Nao ha codigos para processar.");
      return;
    }
    if (erpExecuteOffset >= erpCodesForExecution.length) {
      setErpCodesMessage("Todas as ondas ja foram processadas.");
      return;
    }

    const parsedLimit = Number(erpWaveLimitInput || ERP_SYNC_DEFAULT_WAVE_LIMIT);
    const safeLimit = Math.max(
      1,
      Math.min(Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : ERP_SYNC_DEFAULT_WAVE_LIMIT, ERP_SYNC_MAX_WAVE_LIMIT),
    );

    setErpExecuteLoading(true);
    setErpCodesMessage(null);
    try {
      const wave = await executeErpSyncWave({
        unlockToken: erpUnlockToken,
        codes: erpCodesForExecution,
        offset: erpExecuteOffset,
        limit: safeLimit,
        field: erpSelectedField,
      });

      setErpExecuteOffset(wave.next_offset);
      setErpLastWaveResults(wave.results);
      setErpExecutionSummary(wave.summary);
      if (!wave.has_more) {
        setErpCodesMessage("Sincronizacao concluida para todos os codigos da lista.");
      } else {
        setErpCodesMessage(
          `Onda concluida: ${wave.processed_count} codigo(s). Restante: ${wave.remaining_count}.`,
        );
      }
    } catch (err) {
      setErpCodesMessage(err instanceof Error ? err.message : "Falha ao executar onda.");
    } finally {
      setErpExecuteLoading(false);
    }
  };

  const handleExecuteAllErpWaves = async () => {
    if (!erpUnlockToken) {
      setErpUnlockError("Desbloqueie a secao para continuar.");
      return;
    }
    if (!erpCodesForExecution.length) {
      setErpCodesMessage("Nao ha codigos para processar.");
      return;
    }
    if (erpExecuteOffset >= erpCodesForExecution.length) {
      setErpCodesMessage("Todas as ondas ja foram processadas.");
      return;
    }

    const parsedLimit = Number(erpWaveLimitInput || ERP_SYNC_DEFAULT_WAVE_LIMIT);
    const safeLimit = Math.max(
      1,
      Math.min(Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : ERP_SYNC_DEFAULT_WAVE_LIMIT, ERP_SYNC_MAX_WAVE_LIMIT),
    );

    setErpExecuteLoading(true);
    setErpCodesMessage(null);
    try {
      let offset = erpExecuteOffset;
      const allResults: ErpSyncExecuteItem[] = [];
      const summary = {
        updated: 0,
        no_changes: 0,
        local_not_found: 0,
        erp_not_found: 0,
        no_mapped_fields: 0,
        failed: 0,
      };

      while (offset < erpCodesForExecution.length) {
        const wave = await executeErpSyncWave({
          unlockToken: erpUnlockToken,
          codes: erpCodesForExecution,
          offset,
          limit: safeLimit,
          field: erpSelectedField,
        });

        allResults.push(...wave.results);
        summary.updated += wave.summary.updated;
        summary.no_changes += wave.summary.no_changes;
        summary.local_not_found += wave.summary.local_not_found;
        summary.erp_not_found += wave.summary.erp_not_found;
        summary.no_mapped_fields += wave.summary.no_mapped_fields;
        summary.failed += wave.summary.failed;
        offset = wave.next_offset;
        setErpExecuteOffset(offset);
        setErpLastWaveResults([...allResults]);
        setErpExecutionSummary({ ...summary });
        setErpCodesMessage(
          wave.has_more
            ? `Processando ondas... concluido ${offset}/${erpCodesForExecution.length}.`
            : "Sincronizacao concluida para todos os codigos da lista.",
        );
      }

      setErpExecuteOffset(offset);
      setErpLastWaveResults(allResults);
      setErpExecutionSummary(summary);
    } catch (err) {
      setErpCodesMessage(err instanceof Error ? err.message : "Falha ao executar sincronizacao completa.");
    } finally {
      setErpExecuteLoading(false);
    }
  };

  return (
    <div className="rotas-settings-v2 space-y-4 md:space-y-6">
      <header className="rotas-settings-v2-hero flex flex-wrap items-start justify-between gap-3">
        <div>
          <span className="rotas-settings-v2-eyebrow">ODONTOART</span>
          <h2 className="font-display text-2xl text-ink">Sync</h2>
          <p className="mt-2 text-sm text-ink/60">Sincronização de empresas com o ERP.</p>
        </div>
        <button type="button" onClick={() => void handleLockErpSection()} disabled={!erpHasUnlock || erpUnlockLoading || erpExecuteLoading}
          className="rounded-full border border-sea/30 bg-white px-4 py-2 text-xs font-semibold text-ink/70 disabled:opacity-50">
          {erpUnlockLoading ? "Bloqueando..." : "Bloquear Sync"}
        </button>
      </header>
            <section className="rotas-settings-v2-section space-y-4 rounded-2xl border border-sea/20 bg-sand/20 p-3 md:p-4">
              <header>
                <h3 className="font-display text-lg text-ink">Sincronização por códigos</h3>
                <p className="mt-1 text-xs text-ink/60">
                  Atualize empresas por código ou arquivo, com execução em lotes.
                </p>
              </header>

              {!erpHasUnlock ? (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
                  <p className="text-xs font-semibold text-amber-800">
                    Sync protegido. Informe a senha de liberação para continuar.
                  </p>
                  <div className="mt-3 flex flex-wrap items-end gap-2">
                    <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-semibold text-ink/70">
                      Senha de liberação
                      <input
                        type="password"
                        value={erpReleasePassword}
                        onChange={(event) => setErpReleasePassword(event.target.value)}
                        className="rounded-lg border border-sea/20 bg-white px-3 py-2 text-sm text-ink outline-none focus:border-sea"
                        placeholder="Senha"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => void handleUnlockErpSection()}
                      disabled={erpUnlockLoading}
                      className="inline-flex items-center gap-2 rounded-lg bg-sea px-3 py-2 text-xs font-semibold text-white hover:bg-seaLight disabled:opacity-60"
                    >
                      {erpUnlockLoading ? <LoaderCircle size={14} className="animate-spin" /> : null}
                      {erpUnlockLoading ? "Desbloqueando" : "Desbloquear Sync"}
                    </button>
                  </div>
                  {erpUnlockError && (
                    <p className="mt-2 rounded-lg border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-600">
                      {erpUnlockError}
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                    Sync desbloqueado até{" "}
                    {erpUnlockExpiresAt ? new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" }).format(new Date(erpUnlockExpiresAt)) : "-"}.
                  </div>

                  <div className="grid gap-4 lg:grid-cols-2">
                    <div className="rotas-settings-v2-erp-pane space-y-2 rounded-xl border border-sea/15 bg-white/90 p-3">
                      <p className="text-xs font-semibold text-ink/70">Lista de codigos</p>
                      <textarea
                        aria-label="Códigos para sincronizar"
                        value={erpCodesInput}
                        onChange={(event) => {
                          setErpCodesInput(event.target.value);
      setErpPreview(null);
      setErpExecuteOffset(0);
      setErpPreviewPage(0);
      setErpLastWaveResults([]);
      setErpExecutionSummary(null);
                        }}
                        rows={10}
                        placeholder="Um codigo por linha ou separado por virgula"
                        className="w-full rounded-lg border border-sea/20 bg-white px-3 py-2 text-xs text-ink outline-none focus:border-sea"
                      />
                      <p className="text-[11px] text-ink/60">
                        Codigos unicos prontos para sincronizacao: {erpNormalizedCodes.length}
                      </p>
                    </div>

                    <div className="rotas-settings-v2-erp-pane space-y-4 rounded-xl border border-sea/15 bg-white/90 p-3">
                      <div className="space-y-2">
                        <p className="text-xs font-semibold text-ink/70">Arquivo de códigos</p>
                        <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-sea/25 bg-white px-3 py-2 text-xs font-semibold text-ink/80 hover:border-sea">
                          <UploadCloud size={14} />
                          Selecionar CSV ou XLSX
                          <input
                            type="file"
                            accept=".csv,.xlsx,.xls"
                            className="hidden"
                            onChange={(event) => void handleUploadErpCodes(event)}
                          />
                        </label>
                      <p className="text-[11px] text-ink/60">
                        Informe a coluna <code>codigo</code> ou use a primeira coluna do arquivo.
                      </p>
                    </div>

                      <div className="rotas-settings-v2-erp-progress space-y-2 rounded-lg border border-sea/10 bg-sand/10 p-3">
                        <div>
                          <div className="mb-1 flex items-center justify-between text-[11px] text-ink/60">
                            <span>Execucao total</span>
                            <span>{erpExecutionProgress}%</span>
                          </div>
                          <div className="h-2 overflow-hidden rounded-full bg-sand/40">
                            <div className="h-full rounded-full bg-sea transition-all" style={{ width: `${erpExecutionProgress}%` }} />
                          </div>
                        </div>
                        <div>
                          <div className="mb-1 flex items-center justify-between text-[11px] text-ink/60">
                            <span>Onda atual</span>
                            <span>{erpExecuteLoading ? "em andamento" : erpExecuteOffset >= erpCodesForExecution.length ? "concluida" : "aguardando"}</span>
                          </div>
                          <div className="h-2 overflow-hidden rounded-full bg-sand/40">
                            <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${erpCurrentWaveProgress}%` }} />
                          </div>
                        </div>
                      </div>

                      <div className="grid gap-3 sm:grid-cols-[1fr_auto] lg:grid-cols-[1fr_auto_auto_auto] lg:items-end">
                        <label className="flex flex-col gap-1 text-[11px] font-semibold text-ink/70">
                          Limite do lote (max {ERP_SYNC_MAX_WAVE_LIMIT})
                          <input
                            value={erpWaveLimitInput}
                            onChange={(event) => setErpWaveLimitInput(sanitizeWaveLimit(event.target.value))}
                            className="w-full rounded-lg border border-sea/20 bg-white px-2 py-1 text-xs text-ink outline-none focus:border-sea"
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-[11px] font-semibold text-ink/70">
                          Campo a atualizar
                          <select
                            value={erpSelectedField}
                            onChange={(event) =>
                              setErpSelectedField(event.target.value as (typeof ERP_SYNC_SELECTABLE_FIELDS)[number])
                            }
                            className="w-full rounded-lg border border-sea/20 bg-white px-2 py-1 text-xs text-ink outline-none focus:border-sea"
                          >
                            {ERP_SYNC_SELECTABLE_FIELDS.map((field) => (
                              <option key={field} value={field}>
                                {formatErpSyncFieldLabel(field)}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          type="button"
                          onClick={() => void handlePreviewErpSync()}
                          disabled={erpPreviewLoading || !erpNormalizedCodes.length}
                          className="inline-flex items-center justify-center gap-2 rounded-lg bg-sea px-3 py-2 text-xs font-semibold text-white hover:bg-seaLight disabled:opacity-60"
                        >
                          {erpPreviewLoading ? <LoaderCircle size={14} className="animate-spin" /> : null}
                          {erpPreviewLoading ? "Gerando pré-visualização" : "Gerar pré-visualização"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleExecuteErpWave()}
                          disabled={erpExecuteLoading || !erpCodesForExecution.length || erpRemainingCount <= 0}
                          className="inline-flex items-center justify-center gap-2 rounded-lg border border-sea/30 bg-white px-3 py-2 text-xs font-semibold text-ink/80 hover:border-sea disabled:opacity-60"
                        >
                          {erpExecuteLoading ? <LoaderCircle size={14} className="animate-spin" /> : null}
                          {erpExecuteLoading ? "Executando lote" : "Executar próximo lote"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleExecuteAllErpWaves()}
                          disabled={erpExecuteLoading || !erpCodesForExecution.length || erpRemainingCount <= 0}
                          className="inline-flex items-center justify-center gap-2 rounded-lg border border-sea/30 bg-white px-3 py-2 text-xs font-semibold text-ink/80 hover:border-sea disabled:opacity-60"
                        >
                          {erpExecuteLoading ? <LoaderCircle size={14} className="animate-spin" /> : null}
                          {erpExecuteLoading ? "Executando tudo" : "Executar tudo"}
                        </button>
                      </div>
                    </div>
                  </div>

                  {erpCodesMessage && (
                    <div className="rounded-lg border border-sea/20 bg-white/90 px-3 py-2 text-xs text-ink/70">
                      {erpCodesMessage}
                    </div>
                  )}

                  {erpPreview && (
                    <div className="rotas-settings-v2-erp-pane rounded-xl border border-sea/15 bg-white/90 p-3 text-xs text-ink/80">
                      <p className="font-semibold text-ink">Preview</p>
                      <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                        <p>Total codigos: {erpPreview.total_codes}</p>
                        <p>Encontrados local: {erpPreview.found_local_count}</p>
                        <p>Nao encontrados local: {erpPreview.missing_local_count}</p>
                        <p>Restante para ondas: {erpRemainingCount}</p>
                      </div>
                      {erpPreview.items.length > 0 && (
                        <div className="mt-3">
                          <div className="flex items-center justify-between gap-2">
                            <p className="text-[11px] font-semibold text-ink/70">
                              Pagina {erpPreviewPage + 1} de {erpPreviewTotalPages}
                            </p>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => setErpPreviewPage((page) => Math.max(0, page - 1))}
                                disabled={erpPreviewPage <= 0}
                                className="rounded-lg border border-sea/20 bg-white px-2 py-1 text-[11px] font-semibold text-ink/70 disabled:opacity-50"
                              >
                                Anterior
                              </button>
                              <button
                                type="button"
                                onClick={() => setErpPreviewPage((page) => Math.min(erpPreviewTotalPages - 1, page + 1))}
                                disabled={erpPreviewPage >= erpPreviewTotalPages - 1}
                                className="rounded-lg border border-sea/20 bg-white px-2 py-1 text-[11px] font-semibold text-ink/70 disabled:opacity-50"
                              >
                                Proxima
                              </button>
                            </div>
                          </div>
                          <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                            {erpPreviewItemsPage.map((item) => (
                              <div
                                key={item.code}
                                className="rounded-lg border border-sea/15 bg-sand/20 px-3 py-2 text-[11px] text-ink/70"
                              >
                                <p className="font-semibold text-ink">Codigo {item.code}</p>
                                <p>Local: {item.local_rows_count}</p>
                                <p>Empresa: {item.sample_company ?? "-"}</p>
                                <p>Encontrado: {item.found_local ? "Sim" : "Nao"}</p>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {erpPreview.missing_local_codes.length > 0 && (
                        <p className="mt-2 text-[11px] text-amber-700">
                          Codigos sem cadastro local: {erpPreview.missing_local_codes.slice(0, 20).join(", ")}
                          {erpPreview.missing_local_codes.length > 20 ? " ..." : ""}
                        </p>
                      )}
                    </div>
                  )}

                  {erpExecutionSummary && (
                    <div className="rotas-settings-v2-erp-pane rounded-xl border border-sea/15 bg-white/90 p-3 text-xs text-ink/80">
                      <p className="font-semibold text-ink">Resumo da ultima onda</p>
                      <p className="mt-1 text-[11px] text-ink/60">
                        Campo filtrado: {formatErpSyncFieldLabel(erpSelectedField)}
                      </p>
                      <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
                        <p>Atualizados: {erpExecutionSummary.updated}</p>
                        <p>Sem mudanca: {erpExecutionSummary.no_changes}</p>
                        <p>Sem local: {erpExecutionSummary.local_not_found}</p>
                        <p>Sem ERP: {erpExecutionSummary.erp_not_found}</p>
                        <p>Sem campos: {erpExecutionSummary.no_mapped_fields}</p>
                        <p>Falhas: {erpExecutionSummary.failed}</p>
                      </div>
                    </div>
                  )}

                  {erpLastWaveResults.length > 0 && (
                    <div className="rotas-settings-v2-erp-pane space-y-3 rounded-xl border border-sea/15 bg-white/95 p-3 dark:border-sea/30 dark:bg-slate-950/70">
                      {erpLastWaveResults.map((result) => (
                        <div
                          key={`${result.code}-${result.status}-${result.updated_rows}`}
                          className="rotas-settings-v2-erp-result rounded-xl border border-sea/15 bg-white p-3 dark:border-sea/30 dark:bg-slate-950/80"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <p className="text-sm font-semibold text-ink">Codigo {result.code}</p>
                              <p className="text-[11px] text-ink/60">{formatErpSyncStatusLabel(result.status)}</p>
                            </div>
                            <div className="flex flex-wrap gap-3 text-[11px] text-ink/70">
                              <span>Atualizados: {result.updated_rows}</span>
                              <span>Alterados: {result.changed_rows}</span>
                              <span>Campos lidos: {result.fields.length}</span>
                              <span>Filtro: {formatErpSyncFieldLabel(erpSelectedField)}</span>
                            </div>
                          </div>

                          <div className="mt-3 space-y-3">
                            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                              {result.fields.length ? (
                                sortErpSyncFields(result.fields.filter((fieldName) => fieldName === erpSelectedField)).map((fieldName) => {
                                  const field = (result.field_details ?? []).find((item) => item.field === fieldName) ?? null;
                                  return renderErpSyncFieldCard(result.code, fieldName, field);
                                })
                              ) : (
                                <p className="text-xs text-ink/60 dark:text-slate-300">Nenhum campo lido.</p>
                              )}
                            </div>

                            {!(result.field_details ?? []).length && result.changes.length > 0 && (
                              <div className="rounded-lg border border-sea/15 bg-white px-3 py-2 text-[11px] text-ink/70 dark:border-sea/30 dark:bg-slate-950/70 dark:text-slate-200">
                                <p className="mb-1 font-semibold text-ink dark:text-slate-100">Campos alterados</p>
                                <div className="space-y-1">
                                  {result.changes
                                    .filter((change) => change.field === erpSelectedField)
                                    .map((change) => (
                                    <p key={`${result.code}-${change.field}`}>{formatErpSyncChangeSummary(change)}</p>
                                    ))}
                                </div>
                              </div>
                            )}

                            <div className="rounded-lg border border-sea/15 bg-sand/20 px-3 py-2 text-[11px] text-ink/70 dark:border-sea/30 dark:bg-slate-900/60 dark:text-slate-200">
                              {result.message ?? "Sem observacao."}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
    </div>
  );
}
