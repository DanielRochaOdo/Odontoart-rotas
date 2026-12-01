export const normalizeVisitProfile = (value: string | null) => {
  if (!value) return null;
  const uniqueParts = new Set(
    value
      .replace(/\u2022/g, ",")
      .split(/\s*[,;|]\s*/)
      .map((part) => part.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toUpperCase())
      .filter(Boolean),
  );
  return [...uniqueParts].join(", ") || null;
};

export const profileHasCustomTimes = (value: string | null) =>
  Boolean(value && /\b\d{2}:\d{2}\b/.test(value));
