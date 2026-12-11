import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateLivesPerVisit } from "../src/lib/commercialVisitProductivity";

const visit = (id: string, lives: number | null, changes: {
  completed_at?: string | null;
  no_visit_reason?: string | null;
} = {}) => ({
  id, completed_vidas: lives, completed_at: "2026-12-11T15:00:00Z", no_visit_reason: null, ...changes,
});

test("averages lives over performed visits, including visits that recorded zero", () => {
  assert.deepEqual(calculateLivesPerVisit([visit("a", 12), visit("b", 3), visit("c", 0)]), {
    totalLives: 15, performedVisits: 3, visitsWithLives: 3, missingLives: 0, average: 5,
  });
});

test("pending visits and not-performed registrations do not affect either side of the ratio", () => {
  assert.deepEqual(calculateLivesPerVisit([
    visit("performed", 8),
    visit("pending", 100, { completed_at: null }),
    visit("not-performed", 90, { no_visit_reason: "AUSENTE NO DIA" }),
  ]), { totalLives: 8, performedVisits: 1, visitsWithLives: 1, missingLives: 0, average: 8 });
});

test("unknown lives are counted explicitly and never become zero", () => {
  assert.deepEqual(calculateLivesPerVisit([visit("known", 12), visit("zero", 0), visit("unknown", null)]), {
    totalLives: 12, performedVisits: 3, visitsWithLives: 2, missingLives: 1, average: 6,
  });
  assert.deepEqual(calculateLivesPerVisit([visit("unknown", null)]), {
    totalLives: 0, performedVisits: 1, visitsWithLives: 0, missingLives: 1, average: null,
  });
});

test("no performed visits is distinct from performed visits with zero lives", () => {
  assert.deepEqual(calculateLivesPerVisit([]), {
    totalLives: 0, performedVisits: 0, visitsWithLives: 0, missingLives: 0, average: null,
  });
  assert.equal(calculateLivesPerVisit([visit("pending", null, { completed_at: null })]).average, null);
  assert.equal(calculateLivesPerVisit([visit("zero", 0)]).average, 0);
});

test("the average keeps precision until presentation and does not average seller averages", () => {
  const visits = [visit("a", 1), visit("b", 0), visit("c", 0), visit("d", 10)];
  assert.equal(calculateLivesPerVisit(visits).average, 2.75);
  assert.equal(calculateLivesPerVisit(visits.slice(0, 3)).average, 1 / 3);
});

test("invalid quantities identify the problematic visit instead of being silently discarded", () => {
  for (const value of [NaN, Infinity, -1, 1.5]) {
    assert.throws(() => calculateLivesPerVisit([visit("bad-record", value)]), /Quantidade de vidas inválida na visita bad-record/);
  }
  assert.throws(() => calculateLivesPerVisit([visit("a", Number.MAX_SAFE_INTEGER), visit("b", 1)]), /soma de vidas/);
});
