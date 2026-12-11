import type { VisitLite } from "./dashboardData";

type ProductivityVisit = Pick<VisitLite, "id" | "completed_at" | "no_visit_reason" | "completed_vidas">;

export const calculateLivesPerVisit = (visits: readonly ProductivityVisit[]) => {
  let totalLives = 0;
  let performedVisits = 0;
  let visitsWithLives = 0;
  let missingLives = 0;

  for (const visit of visits) {
    if (visit.completed_at === null || visit.no_visit_reason !== null) continue;
    performedVisits += 1;
    if (visit.completed_vidas === null) {
      missingLives += 1;
      continue;
    }
    if (!Number.isSafeInteger(visit.completed_vidas) || visit.completed_vidas < 0) {
      throw new Error(`Quantidade de vidas inválida na visita ${visit.id}: ${visit.completed_vidas}.`);
    }
    totalLives += visit.completed_vidas;
    visitsWithLives += 1;
  }

  if (!Number.isSafeInteger(totalLives)) {
    throw new Error("A soma de vidas das visitas excede o limite numérico permitido.");
  }
  return {
    totalLives,
    performedVisits,
    visitsWithLives,
    missingLives,
    average: visitsWithLives > 0 ? totalLives / visitsWithLives : null,
  };
};
