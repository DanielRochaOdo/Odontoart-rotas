export type OdontoartPlanoCodigo = 2 | 18 | 19 | 20;

export type OdontoartPlanoValor = {
  planoCodigo: OdontoartPlanoCodigo;
  planoNome: "ODONTOART PJ INDIVIDUAL" | "Multimaster" | "Multiplus" | "Multiprev";
  valorTitular: number | null;
  valorDependente: number | null;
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
  empresa: { HistoricoReajuste?: OdontoartHistoricoReajusteRow[] | null },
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
