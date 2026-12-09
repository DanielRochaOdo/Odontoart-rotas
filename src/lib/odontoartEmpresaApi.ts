import { getNativeApi } from "./nativeApi";

export type OdontoartPlanoCodigo = 2 | 18 | 19 | 20;

export type OdontoartPlanoValor = {
  planoCodigo: OdontoartPlanoCodigo;
  planoNome: "ODONTOART PJ INDIVIDUAL" | "Multimaster" | "Multiplus" | "Multiprev";
  valorTitular: number | null;
  valorDependente: number | null;
};

type OdontoartPrecoPlanoRow = {
  Plano?: number | string | null;
  ValorTitular?: number | string | null;
  ValorDependente?: number | string | null;
};

export type OdontoartEmpresaResponseRow = {
  Id?: number | string | null;
  AnoMesPrimeiroPagamento?: string | number | null;
  anoMesPrimeiroPagamento?: string | number | null;
  AnoMesPrimeiroPgto?: string | number | null;
  anoMesPrimeiroPgto?: string | number | null;
  DataContrato?: string | null;
  dataContrato?: string | null;
  Cnpj?: string | number | null;
  CNPJ?: string | number | null;
  cnpj?: string | number | null;
  CnpjCpf?: string | number | null;
  NomeFantasia?: string | null;
  NomeFantazia?: string | null;
  RazaoSocial?: string | null;
  NomeSituacao?: string | null;
  nomeSituacao?: string | null;
  ValorTitular?: number | string | null;
  Cep?: string | number | null;
  CEP?: string | number | null;
  cep?: string | number | null;
  CobrancaCep?: string | number | null;
  cobrancaCep?: string | number | null;
  FaturaCep?: string | number | null;
  faturaCep?: string | number | null;
  UfNome?: string | null;
  MunicipioNome?: string | null;
  Logradouro?: string | null;
  Numero?: number | string | null;
  BairroNome?: string | null;
  EmpresaGrupo?: string | null;
  empresaGrupo?: string | null;
  Corte?: number | string | null;
  Vencimento?: number | string | null;
  ObservacaoComercial?: string | null;
  PrecoPlano?: OdontoartPrecoPlanoRow[] | null;
  HistoricoReajuste?: OdontoartHistoricoReajusteRow[] | null;
};

export const ODONTOART_PLANOS: ReadonlyArray<{ codigo: OdontoartPlanoCodigo; nome: OdontoartPlanoValor["planoNome"] }> = [
  { codigo: 2, nome: "ODONTOART PJ INDIVIDUAL" },
  { codigo: 18, nome: "Multiprev" },
  { codigo: 19, nome: "Multiplus" },
  { codigo: 20, nome: "Multimaster" },
];

export type OdontoartHistoricoReajusteRow = {
  IdReajuste: number | string;
  CdPlano: number | string;
  EmpresaReajuste: number | string;
  EmpresaDataReajuste: string;
  EmpresaValorAnterior: number | string;
  EmpresaValorAtual: number | string;
};

export type OdontoartReajuste = {
  id: number;
  planoCodigo: OdontoartPlanoCodigo;
  data: string;
  percentual: number;
  valorAnterior: number;
  valorAtual: number;
};

const parseReajusteNumber = (value: unknown, context: string): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    // The ERP sends Brazilian decimal strings, including four decimal places.
    const brazilian = /^[+-]?(?:\d+|\d{1,3}(?:\.\d{3})+),\d+$/.test(trimmed);
    const decimal = /^[+-]?\d+(?:\.\d+)?$/.test(trimmed);
    if (brazilian || decimal) {
      const parsed = Number(brazilian ? trimmed.replace(/\./g, "").replace(",", ".") : trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  throw new Error(`Histórico de reajustes inválido: ${context} deve ser um número válido.`);
};

const parseReajusteDate = (value: unknown, context: string): string => {
  const match = typeof value === "string" ? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim()) : null;
  if (match) {
    const [, day, month, year] = match;
    const iso = `${year}-${month}-${day}`;
    const date = new Date(`${iso}T12:00:00Z`);
    if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso) return iso;
  }
  throw new Error(`Histórico de reajustes inválido: ${context} deve conter uma data válida em DD/MM/AAAA.`);
};

export const extractOdontoartHistoricoReajustes = (
  empresa: OdontoartEmpresaResponseRow,
): OdontoartReajuste[] => {
  const rows = empresa.HistoricoReajuste;
  if (rows === undefined || rows === null) return [];
  if (!Array.isArray(rows)) throw new Error("Histórico de reajustes inválido: HistoricoReajuste deve ser uma lista.");

  const result: OdontoartReajuste[] = [];
  const ids = new Set<string>();
  rows.forEach((row, index) => {
    const context = `HistoricoReajuste[${index}]`;
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`Histórico de reajustes inválido: ${context} deve ser um registro.`);
    }
    const codigo = parseReajusteNumber(row.CdPlano, `${context}.CdPlano`);
    if (!Number.isSafeInteger(codigo) || codigo <= 0) {
      throw new Error(`Histórico de reajustes inválido: ${context}.CdPlano deve ser um código inteiro positivo.`);
    }
    if (codigo !== 2 && codigo !== 18 && codigo !== 19 && codigo !== 20) return;
    const id = parseReajusteNumber(row.IdReajuste, `${context}.IdReajuste`);
    const idKey = `${codigo}:${id}`;
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(idKey)) {
      throw new Error(`Histórico de reajustes inválido: ${context}.IdReajuste deve ser um identificador positivo e único.`);
    }
    ids.add(idKey);
    const recordContext = `${context} (plano ${codigo}, reajuste ${id})`;
    result.push({
      id,
      planoCodigo: codigo,
      data: parseReajusteDate(row.EmpresaDataReajuste, `${recordContext}.EmpresaDataReajuste`),
      percentual: parseReajusteNumber(row.EmpresaReajuste, `${recordContext}.EmpresaReajuste`),
      valorAnterior: parseReajusteNumber(row.EmpresaValorAnterior, `${recordContext}.EmpresaValorAnterior`),
      valorAtual: parseReajusteNumber(row.EmpresaValorAtual, `${recordContext}.EmpresaValorAtual`),
    });
  });
  return result.sort((a, b) => b.data.localeCompare(a.data) || b.id - a.id);
};

const PLANO_CODE_KEYS = [
  "Plano",
  "plano",
  "IdPlano",
  "idPlano",
  "PlanoId",
  "planoId",
  "CodigoPlano",
  "codigoPlano",
  "id",
] as const;

const PLANO_VALOR_TITULAR_KEYS = [
  "ValorTitular",
  "valorTitular",
  "valor_titular",
  "Titular",
  "titular",
] as const;

const PLANO_VALOR_DEPENDENTE_KEYS = [
  "ValorDependente",
  "valorDependente",
  "valor_dependente",
  "Dependente",
  "dependente",
] as const;

const parseNumberFromUnknown = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\./g, "").replace(",", ".").trim();
  if (!normalized) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

const parsePlanoCodigo = (value: unknown): OdontoartPlanoCodigo | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value === 2 || value === 18 || value === 19 || value === 20) return value;
    return null;
  }
  if (typeof value === "string") {
    const normalized = value.trim();
    const parsed = Number(normalized);
    if (parsed === 2 || parsed === 18 || parsed === 19 || parsed === 20) return parsed;
    const firstNumber = Number(normalized.match(/\d+/)?.[0] ?? "");
    if (firstNumber === 2 || firstNumber === 18 || firstNumber === 19 || firstNumber === 20) return firstNumber;
  }
  if (typeof value === "object" && value !== null) {
    const maybeRecord = value as Record<string, unknown>;
    const nested =
      parsePlanoCodigo(maybeRecord.Plano) ??
      parsePlanoCodigo(maybeRecord.plano) ??
      parsePlanoCodigo(maybeRecord.id);
    if (nested) return nested;
  }
  return null;
};

const readRecordValueByKeyInsensitive = (record: Record<string, unknown>, key: string) => {
  if (key in record) return record[key];
  const target = key.toLowerCase();
  const foundKey = Object.keys(record).find((candidate) => candidate.toLowerCase() === target);
  if (!foundKey) return undefined;
  return record[foundKey];
};

const readRecordValueByKeys = (record: Record<string, unknown>, keys: readonly string[]) => {
  for (const key of keys) {
    const value = readRecordValueByKeyInsensitive(record, key);
    if (value !== undefined) return value;
  }
  return undefined;
};

const collectPlanoCandidates = (
  value: unknown,
  target: Array<{
    codigo: OdontoartPlanoCodigo;
    valorTitular: number | null;
    valorDependente: number | null;
  }>,
  depth = 0,
) => {
  if (depth > 6 || value === null || value === undefined) return;

  if (Array.isArray(value)) {
    value.forEach((item) => collectPlanoCandidates(item, target, depth + 1));
    return;
  }

  if (typeof value !== "object") return;

  const record = value as Record<string, unknown>;
  const rawPlano = readRecordValueByKeys(record, PLANO_CODE_KEYS);
  const codigo = parsePlanoCodigo(rawPlano);
  const valorTitular = parseNumberFromUnknown(readRecordValueByKeys(record, PLANO_VALOR_TITULAR_KEYS));
  const valorDependente = parseNumberFromUnknown(readRecordValueByKeys(record, PLANO_VALOR_DEPENDENTE_KEYS));
  const hasPlanoField = rawPlano !== undefined;
  const hasAnyValorField =
    readRecordValueByKeys(record, PLANO_VALOR_TITULAR_KEYS) !== undefined ||
    readRecordValueByKeys(record, PLANO_VALOR_DEPENDENTE_KEYS) !== undefined;

  if (codigo && (hasPlanoField || hasAnyValorField)) {
    target.push({
      codigo,
      valorTitular,
      valorDependente,
    });
  }

  Object.values(record).forEach((nested) => collectPlanoCandidates(nested, target, depth + 1));
};

export const extractOdontoartPlanoValores = (
  empresa: OdontoartEmpresaResponseRow,
): OdontoartPlanoValor[] => {
  const byPlano = new Map<
    OdontoartPlanoCodigo,
    { valorTitular: number | null; valorDependente: number | null }
  >();

  const candidates: Array<{
    codigo: OdontoartPlanoCodigo;
    valorTitular: number | null;
    valorDependente: number | null;
  }> = [];

  collectPlanoCandidates(empresa, candidates);

  candidates.forEach((candidate) => {
    const previous = byPlano.get(candidate.codigo);
    byPlano.set(candidate.codigo, {
      valorTitular: candidate.valorTitular ?? previous?.valorTitular ?? null,
      valorDependente: candidate.valorDependente ?? previous?.valorDependente ?? null,
    });
  });

  return ODONTOART_PLANOS.map(({ codigo, nome }) => {
    const row = byPlano.get(codigo);
    return {
      planoCodigo: codigo,
      planoNome: nome,
      valorTitular: row?.valorTitular ?? null,
      valorDependente: row?.valorDependente ?? null,
    };
  });
};

export const resolveOdontoartValorTitular = (empresa: OdontoartEmpresaResponseRow) => {
  const fromPlanos = extractOdontoartPlanoValores(empresa).find((plano) => plano.valorTitular !== null);
  if (fromPlanos?.valorTitular !== null && fromPlanos?.valorTitular !== undefined) {
    return fromPlanos.valorTitular;
  }
  return parseNumberFromUnknown(empresa.ValorTitular);
};

const OBS_CANDIDATE_KEYS = [
  "ObservacaoComercial",
  "observacaoComercial",
  "observacao_comercial",
  "ObsComercial",
  "obsComercial",
];

const SITUACAO_CANDIDATE_KEYS = [
  "NomeSituacao",
  "nomeSituacao",
  "nome_situacao",
  "NomeSituação",
  "nomeSituação",
  "SituacaoNome",
  "situacaoNome",
  "situacao",
  "status",
];

const readStringByKeysFromUnknown = (value: unknown, keys: string[], depth = 0): string | null => {
  if (depth > 4 || value === null || value === undefined) return null;
  if (typeof value === "string") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = readStringByKeysFromUnknown(item, keys, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== "object") return null;

  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  for (const nested of Object.values(record)) {
    const found = readStringByKeysFromUnknown(nested, keys, depth + 1);
    if (found) return found;
  }

  return null;
};

const readGrupoFromUnknown = (value: unknown) => {
  const direct = readStringByKeysFromUnknown(value, ["EmpresaGrupo"]);
  if (direct) return direct;
  return null;
};

const readObsFromUnknown = (value: unknown) =>
  readStringByKeysFromUnknown(value, OBS_CANDIDATE_KEYS, 0);

const readSituacaoFromUnknown = (value: unknown) =>
  readStringByKeysFromUnknown(value, SITUACAO_CANDIDATE_KEYS, 0);

const extractEmpresaFromPayload = (payload: unknown): OdontoartEmpresaResponseRow | null => {
  let empresa: OdontoartEmpresaResponseRow | null = null;
  if (payload && typeof payload === "object") {
    const asRecord = payload as Record<string, unknown>;
    const dados = asRecord.dados;
    if (Array.isArray(dados) && dados.length > 0 && dados[0] && typeof dados[0] === "object") {
      empresa = dados[0] as OdontoartEmpresaResponseRow;
    } else if (Array.isArray(payload) && payload.length > 0 && payload[0] && typeof payload[0] === "object") {
      empresa = payload[0] as OdontoartEmpresaResponseRow;
    }
  }
  if (!empresa) return null;

  const situacao =
    empresa.NomeSituacao?.trim() ||
    empresa.nomeSituacao?.trim() ||
    readSituacaoFromUnknown(empresa) ||
    readSituacaoFromUnknown(payload) ||
    null;

  return {
    ...empresa,
    NomeSituacao: situacao,
  };
};

const fetchEmpresaPayloadById = async (empresaId: string) => {
  const trimmedEmpresaId = empresaId.trim();
  if (!trimmedEmpresaId) return null as unknown;
  const query = new URLSearchParams({ empresaId: trimmedEmpresaId });
  const result = await getNativeApi<{ payload: unknown }>(`/api/erp/empresa?${query.toString()}`);
  return result.payload;
};

export const fetchEmpresaByEmpresaId = async (empresaId: string) => {
  const payload = await fetchEmpresaPayloadById(empresaId);
  return extractEmpresaFromPayload(payload);
};

export const fetchObservacaoComercialByEmpresaId = async (empresaId: string) => {
  const payload = await fetchEmpresaPayloadById(empresaId);
  const empresa = extractEmpresaFromPayload(payload);
  if (empresa?.ObservacaoComercial && empresa.ObservacaoComercial.trim()) {
    return empresa.ObservacaoComercial.trim();
  }
  return readObsFromUnknown(payload);
};

export const extractOdontoartGrupo = (empresa: OdontoartEmpresaResponseRow, payload?: unknown) =>
  readGrupoFromUnknown(empresa) ?? readGrupoFromUnknown(payload) ?? null;
