const pad2 = (value: number) => String(value).padStart(2, "0");
const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const toIso = (year: number, month: number, day: number) => {
  if (year < 1900 || year > 9999 || month < 1 || month > 12) return null;
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > days[month - 1]) return null;
  return `${year}-${pad2(month)}-${pad2(day)}`;
};

const parseDate = (value: unknown) => {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  const formats: Array<{ regex: RegExp; parts: (match: RegExpMatchArray) => [number, number, number] }> = [
    { regex: /^(\d{2})\/(\d{4})$/, parts: (m) => [Number(m[2]), Number(m[1]), 1] },
    { regex: /^(\d{2})\/(\d{2})\/(\d{4})$/, parts: (m) => [Number(m[3]), Number(m[2]), Number(m[1])] },
    { regex: /^(\d{4})-(\d{2})-(\d{2})$/, parts: (m) => [Number(m[1]), Number(m[2]), Number(m[3])] },
    { regex: /^(\d{4})\/(\d{2})\/(\d{2})$/, parts: (m) => [Number(m[1]), Number(m[2]), Number(m[3])] },
    { regex: /^(\d{4})(\d{2})(\d{2})$/, parts: (m) => [Number(m[1]), Number(m[2]), Number(m[3])] },
    { regex: /^(\d{4})-(\d{2})$/, parts: (m) => [Number(m[1]), Number(m[2]), 1] },
    { regex: /^(\d{4})\/(\d{2})$/, parts: (m) => [Number(m[1]), Number(m[2]), 1] },
    { regex: /^(\d{4})(\d{2})$/, parts: (m) => [Number(m[1]), Number(m[2]), 1] },
  ];

  for (const format of formats) {
    const match = raw.match(format.regex);
    if (!match) continue;
    return toIso(...format.parts(match));
  }
  return null;
};

const field = (record: Record<string, unknown>, names: string[]) => {
  const keys = new Map(Object.keys(record).map((key) => [key.toLowerCase(), key]));
  for (const name of names) {
    const key = keys.get(name.toLowerCase());
    const value = key === undefined ? undefined : record[key];
    if (value !== null && value !== undefined && String(value).trim() !== "") return value;
  }
  return undefined;
};

export const resolveFilaDataContrato = (payload: unknown) => {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const rows = Array.isArray(record.dados) ? record.dados : Array.isArray(payload) ? payload : [];
  const company = rows[0];
  if (!company || typeof company !== "object") return null;

  const empresa = company as Record<string, unknown>;
  const firstPayment = parseDate(field(empresa, [
    "AnoMesPrimeiroPagamento", "anoMesPrimeiroPagamento", "AnoMesPrimeiroPgto",
    "anoMesPrimeiroPgto", "ANO_MES_PRIMEIRO_PAGAMENTO",
  ]));
  return firstPayment ?? parseDate(field(empresa, ["DataContrato", "dataContrato"]));
};
