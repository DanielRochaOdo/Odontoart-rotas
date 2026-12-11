export type CommercialMonthTotal = { month: string; total: number };

export type CommercialMonthComparison =
  | { status: "insufficient"; monthCount: number }
  | { status: "tie"; monthCount: number; total: number }
  | { status: "compared"; monthCount: number; best: CommercialMonthTotal; worst: CommercialMonthTotal };

const monthFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Fortaleza",
  year: "numeric",
  month: "2-digit",
});

export const getCommercialCurrentMonth = (now = new Date()) => monthFormatter.format(now);

export const compareCommercialMonths = (
  monthlyTotals: ReadonlyMap<string, number>,
  currentMonth: string,
): CommercialMonthComparison => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(currentMonth)) {
    throw new Error(`Mês de referência inválido para a comparação comercial: ${currentMonth}.`);
  }
  const rows: CommercialMonthTotal[] = [];
  for (const [month, total] of monthlyTotals) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !Number.isFinite(total) || total < 0) {
      throw new Error(`Total mensal inválido para a comparação comercial: ${month} (${total}).`);
    }
    if (month < currentMonth && total > 0) rows.push({ month, total });
  }
  if (rows.length < 2) return { status: "insufficient", monthCount: rows.length };

  // In a tie for either extreme, keep the most recent closed month.
  rows.sort((left, right) => right.month.localeCompare(left.month));
  const best = rows.reduce((selected, row) => row.total > selected.total ? row : selected);
  const worst = rows.reduce((selected, row) => row.total < selected.total ? row : selected);
  if (best.total === worst.total) return { status: "tie", monthCount: rows.length, total: best.total };
  return { status: "compared", monthCount: rows.length, best, worst };
};
