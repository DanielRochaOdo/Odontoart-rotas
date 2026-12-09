export type MovementRange = { competence: string; from: string; to: string };
export type KpiMovement = MovementRange & { entries: number; exits: number; category: string };

export const splitPeriodByCompetence = (from: string, to: string): MovementRange[] => {
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T00:00:00.000Z`);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || from > to
    || start.toISOString().slice(0, 10) !== from || end.toISOString().slice(0, 10) !== to) {
    throw new Error(`Invalid KPI period: ${from} to ${to}`);
  }
  const ranges: MovementRange[] = [];
  for (let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)); cursor <= end;
    cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1))) {
    const monthEnd = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0));
    ranges.push({
      competence: cursor.toISOString().slice(0, 10),
      from: (cursor < start ? start : cursor).toISOString().slice(0, 10),
      to: (monthEnd > end ? end : monthEnd).toISOString().slice(0, 10),
    });
  }
  return ranges;
};

export const resolveKpiCategory = (entries: number, exits: number) => {
  if (entries === 0 && exits > 0) return "So perda";
  if (entries > 0 && exits === 0) return "So ganho";
  if (entries > exits) return "Crescimento";
  if (exits > entries) return "Queda";
  return "Neutro";
};

export const readKpiCount = (value: unknown) => {
  if ((typeof value !== "string" && typeof value !== "number") || String(value).trim() === "") return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
};
