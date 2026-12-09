import { ODONTOART_PLANOS, extractOdontoartHistoricoReajustes, type OdontoartHistoricoReajusteRow } from "./erpPlans.js";

export const erpSharedFields = ["cnpj", "empresa", "grupo", "obs_comercial", "corte", "venc", "valor", "vidas_qtde", "situacao"] as const;
export const erpAddressFields = ["cidade", "uf", "endereco", "complemento", "bairro", "cep"] as const;
export type ErpSyncField = typeof erpSharedFields[number] | typeof erpAddressFields[number];
export type ErpSyncUpdates = Partial<Record<ErpSyncField, string | number>>;

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const read = (company: Record<string, unknown>, ...keys: string[]) => {
  for (const key of keys) {
    const found = Object.keys(company).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
    if (found !== undefined && company[found] !== null && company[found] !== undefined && company[found] !== "") return company[found];
  }
  return undefined;
};

export const normalizeSyncCode = (value: string | number) => String(value).trim().replace(/\.\d+$/, "");
export const parseErpSyncCodes = (values: string[]) => {
  const codes = [...new Set(values.flatMap((value) => value.split(/[\n,;]+/).map(normalizeSyncCode).filter(Boolean)))];
  return codes;
};

export const parseErpNumber = (value: unknown, field: string): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const text = value.trim();
    const br = /^[+-]?(?:\d+|\d{1,3}(?:\.\d{3})+),\d+$/.test(text);
    if (br || /^[+-]?\d+(?:\.\d+)?$/.test(text)) {
      const number = Number(br ? text.replace(/\./g, "").replace(",", ".") : text);
      if (Number.isFinite(number)) return number;
    }
  }
  throw new Error(`ERP retornou um número inválido para ${field}.`);
};

export const normalizeErpSyncValue = (field: ErpSyncField, value: unknown): string | number | null => {
  if (value === null || value === undefined || value === "") return null;
  if (["corte", "venc", "valor", "vidas_qtde"].includes(field)) return parseErpNumber(value, field);
  if (typeof value !== "string" && typeof value !== "number") throw new Error(`Valor cadastral inválido em ${field}.`);
  return String(value).trim() || null;
};

export const prepareErpCompany = (payload: unknown, code: string) => {
  if (!record(payload) || !Array.isArray(payload.dados)) throw new Error("Resposta incompleta do ERP: dados deve ser uma lista.");
  if (!payload.dados.length) return null;
  const matches = payload.dados.filter((row) => record(row) && ["string", "number"].includes(typeof row.Id) && normalizeSyncCode(row.Id as string | number) === code);
  if (matches.length !== 1) throw new Error(`ERP retornou ${matches.length} correspondências exatas para o código ${code}.`);
  const company = matches[0] as Record<string, unknown>;
  const updates: ErpSyncUpdates = {};
  const preserved: string[] = [];
  const textField = (field: ErpSyncField, ...keys: string[]) => {
    const raw = read(company, ...keys);
    if (raw === undefined || (typeof raw === "string" && !raw.trim())) { preserved.push(field); return; }
    if (typeof raw !== "string" && typeof raw !== "number") throw new Error(`ERP retornou um texto inválido para ${field}.`);
    updates[field] = String(raw).trim();
  };
  textField("empresa", "NomeFantazia", "NomeFantasia", "RazaoSocial");
  if (!updates.empresa) throw new Error("Resposta incompleta do ERP: nome da empresa ausente.");
  textField("cnpj", "CNPJ", "CnpjCpf");
  if (updates.cnpj) {
    const digits = String(updates.cnpj).replace(/\D/g, "");
    if (digits.length !== 14) throw new Error("ERP retornou CNPJ inválido; eram esperados 14 dígitos.");
    updates.cnpj = `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  }
  textField("grupo", "EmpresaGrupo", "Grupo");
  textField("obs_comercial", "ObservacaoComercial", "observacao_comercial", "ObsComercial");
  textField("situacao", "NomeSituacao", "situacao", "status");
  for (const [field, keys] of [["corte", ["Corte", "DiaCorte"]], ["venc", ["Vencimento", "DiaVencimento", "Venc"]]] as const) {
    const raw = read(company, ...keys);
    if (raw === undefined) { preserved.push(field); continue; }
    const value = parseErpNumber(raw, field);
    if (!Number.isInteger(value) || value < 0 || value > 31) throw new Error(`ERP retornou dia inválido para ${field}.`);
    updates[field] = value;
  }
  let price: unknown;
  if (company.PrecoPlano !== undefined && company.PrecoPlano !== null) {
    if (!Array.isArray(company.PrecoPlano)) throw new Error("ERP retornou PrecoPlano inválido.");
    if (company.PrecoPlano.some((row) => !record(row))) throw new Error("ERP retornou um registro inválido em PrecoPlano.");
    // Match the company form: supported plans in 2/18/19/20 order take
    // precedence over the top-level price, regardless of ERP array order.
    for (const plan of ODONTOART_PLANOS) {
      const matches = company.PrecoPlano.filter((row) => Number(read(row, "Plano", "IdPlano", "PlanoId", "CodigoPlano", "id")) === plan.codigo);
      if (matches.length > 1) throw new Error(`ERP retornou preços duplicados para o plano ${plan.codigo}.`);
      if (matches.length) price = read(matches[0], "ValorTitular", "valor_titular", "Titular");
      if (price !== undefined) break;
    }
  }
  if (price === undefined) price = read(company, "ValorTitular");
  if (price === undefined) preserved.push("valor");
  else {
    updates.valor = parseErpNumber(price, "ValorTitular");
    if (updates.valor < 0) throw new Error("ERP retornou ValorTitular negativo.");
  }
  // Same source as KPI. Missing values must never become zero.
  const lives = parseErpNumber(read(company, "AssociadoTotal"), "AssociadoTotal");
  if (!Number.isSafeInteger(lives) || lives < 0) throw new Error("ERP retornou AssociadoTotal inválido.");
  updates.vidas_qtde = lives;
  textField("cidade", "MunicipioNome", "Cidade");
  textField("uf", "UfNome", "UF");
  textField("bairro", "BairroNome", "Bairro");
  textField("complemento", "Complemento");
  textField("cep", "Cep", "CobrancaCep", "FaturaCep");
  if (updates.cep) {
    const digits = String(updates.cep).replace(/\D/g, "");
    if (digits.length !== 8) throw new Error("ERP retornou CEP inválido; eram esperados 8 dígitos.");
    updates.cep = `${digits.slice(0, 5)}-${digits.slice(5)}`;
  }
  const street = read(company, "Logradouro");
  const number = read(company, "Numero");
  if (street !== undefined) {
    if (typeof street !== "string" || !street.trim() || (number !== undefined && typeof number !== "string" && typeof number !== "number")) throw new Error("ERP retornou endereço inválido.");
    updates.endereco = [street.trim(), number === undefined ? null : String(number).trim()].filter(Boolean).join(", ");
  } else preserved.push("endereco");
  const history = extractOdontoartHistoricoReajustes({ HistoricoReajuste: company.HistoricoReajuste as OdontoartHistoricoReajusteRow[] | null | undefined });
  const warnings = preserved.length ? [`Campos ausentes ou vazios preservados: ${preserved.join(", ")}.`] : [];
  if (company.HistoricoReajuste === undefined || company.HistoricoReajuste === null) warnings.push("Histórico de reajustes não informado pelo ERP; registros existentes preservados.");
  return { updates, history, warnings };
};
