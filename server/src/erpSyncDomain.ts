export const erpSyncFields = [
  "cnpj", "empresa", "grupo", "obs_comercial", "corte", "venc", "valor",
  "vidas_qtde", "situacao", "cidade", "uf", "endereco", "complemento", "bairro", "cep",
] as const;

export type ErpSyncField = typeof erpSyncFields[number];
export type ErpSyncValue = string | number | null;
export type ErpSyncUpdates = Partial<Record<ErpSyncField, string | number>>;

const numberValue = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\./g, "").replace(",", ".").trim();
  if (!normalized) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const readKey = (record: Record<string, unknown>, key: string) => {
  const entry = Object.entries(record).find(([candidate]) => candidate.toLowerCase() === key.toLowerCase());
  return entry?.[1];
};

const readKeys = (record: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    const value = readKey(record, key);
    if (value !== undefined) return value;
  }
  return undefined;
};

const readStringDeep = (value: unknown, keys: string[], depth = 0): string | null => {
  if (depth > 5 || value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = readStringDeep(entry, keys, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  const record = object(value);
  if (!record) return null;
  for (const key of keys) {
    const candidate = readKey(record, key);
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
  }
  for (const child of Object.values(record)) {
    const found = readStringDeep(child, keys, depth + 1);
    if (found !== null) return found;
  }
  return null;
};

const normalizedDigits = (value: string | null, length: number) => {
  const digits = (value ?? "").replace(/\D/g, "").slice(0, length);
  return digits.length === length ? digits : null;
};

export const extractErpCompany = (payload: unknown) => {
  const root = object(payload);
  const rows = Array.isArray(root?.dados) ? root.dados : Array.isArray(payload) ? payload : [];
  return object(rows[0]);
};

export const buildErpUpdates = (company: Record<string, unknown>, payload: unknown): ErpSyncUpdates => {
  const updates: ErpSyncUpdates = {};
  const cnpjDigits = normalizedDigits(String(readKeys(company, ["CNPJ", "Cnpj", "cnpj", "CnpjCpf"]) ?? ""), 14);
  if (cnpjDigits) updates.cnpj = `${cnpjDigits.slice(0, 2)}.${cnpjDigits.slice(2, 5)}.${cnpjDigits.slice(5, 8)}/${cnpjDigits.slice(8, 12)}-${cnpjDigits.slice(12)}`;

  const name = readStringDeep(company, ["NomeFantazia", "NomeFantasia", "RazaoSocial"]);
  if (name) updates.empresa = name;
  const group = readKey(company, "EmpresaGrupo") ?? readStringDeep(company, ["EmpresaGrupo", "empresaGrupo", "Grupo", "grupo"]) ?? readStringDeep(payload, ["EmpresaGrupo", "empresaGrupo", "Grupo", "grupo"]);
  if (group !== null && group !== undefined && String(group).trim()) updates.grupo = String(group).trim();
  const commercialNote = readStringDeep(company, ["ObservacaoComercial", "observacaoComercial", "observacao_comercial", "ObsComercial", "obsComercial"])
    ?? readStringDeep(payload, ["ObservacaoComercial", "observacaoComercial"]);
  if (commercialNote) updates.obs_comercial = commercialNote;

  const corte = numberValue(readKeys(company, ["Corte", "corte", "DiaCorte", "diaCorte"]));
  if (corte !== null) updates.corte = corte;
  const venc = numberValue(readKeys(company, ["Vencimento", "vencimento", "DiaVencimento", "diaVencimento", "Venc", "venc"]));
  if (venc !== null) updates.venc = venc;
  const valorDirect = numberValue(readKey(company, "ValorTitular"));
  const planRows = readKey(company, "PrecoPlano");
  const valor = valorDirect ?? (Array.isArray(planRows)
    ? planRows.map((row) => numberValue(readKey(object(row) ?? {}, "ValorTitular"))).find((entry) => entry !== null) ?? null
    : null);
  if (valor !== null) updates.valor = valor;
  const vidas = numberValue(readKeys(company, ["AssociadoTotal", "associadoTotal", "associado_total"]));
  if (vidas !== null) updates.vidas_qtde = vidas;

  const status = readStringDeep(company, ["NomeSituacao", "nomeSituacao", "situacao", "status"])
    ?? readStringDeep(payload, ["NomeSituacao", "nomeSituacao", "situacao", "status"]);
  if (status) updates.situacao = status;
  const city = readStringDeep(company, ["MunicipioNome", "municipioNome", "Cidade", "cidade"]);
  if (city) updates.cidade = city;
  const uf = readStringDeep(company, ["UfNome", "ufNome", "UF", "uf"]);
  if (uf) updates.uf = uf;
  const street = readStringDeep(company, ["Logradouro", "logradouro"]);
  const number = readStringDeep(company, ["Numero", "numero"]);
  const address = [street, number].filter((part): part is string => Boolean(part?.trim())).join(", ");
  if (address) updates.endereco = address;
  const complement = readStringDeep(company, ["Complemento", "complemento"]);
  if (complement) updates.complemento = complement;
  const neighborhood = readStringDeep(company, ["BairroNome", "bairroNome", "Bairro", "bairro"]);
  if (neighborhood) updates.bairro = neighborhood;
  const cepRaw = readStringDeep(company, ["Cep", "CEP", "cep", "CobrancaCep", "cobrancaCep", "FaturaCep", "faturaCep"]);
  const cepDigits = normalizedDigits(cepRaw, 8);
  if (cepDigits) updates.cep = `${cepDigits.slice(0, 5)}-${cepDigits.slice(5)}`;
  return updates;
};

const numericFields = new Set<ErpSyncField>(["corte", "venc", "valor", "vidas_qtde"]);

export const normalizeErpSyncValue = (field: ErpSyncField, value: unknown): ErpSyncValue => {
  if (value === null || value === undefined) return null;
  if (numericFields.has(field)) return numberValue(value);
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
};

export const parseErpSyncCodes = (values: string[]) => {
  const codes: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    for (const part of value.split(/[\n,;]+/g)) {
      const code = part.trim();
      if (code && !seen.has(code)) {
        seen.add(code);
        codes.push(code);
      }
    }
  }
  if (codes.length > 1000) throw new Error("Limite excedido: máximo de 1000 códigos por solicitação.");
  return codes;
};
