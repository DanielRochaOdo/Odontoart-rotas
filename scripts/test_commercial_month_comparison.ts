import assert from "node:assert/strict";
import { test } from "node:test";
import { compareCommercialMonths, getCommercialCurrentMonth } from "../src/lib/commercialMonthComparison";

test("a December view compares closed historical months instead of December with itself", () => {
  const history = new Map([["2026-09", 350], ["2026-10", 80], ["2026-11", 220], ["2026-12", 189]]);
  assert.deepEqual(compareCommercialMonths(history, "2026-12"), {
    status: "compared", monthCount: 3,
    best: { month: "2026-09", total: 350 },
    worst: { month: "2026-10", total: 80 },
  });
});

test("empty history, only the current month and one closed month never create a self comparison", () => {
  assert.deepEqual(compareCommercialMonths(new Map(), "2026-12"), { status: "insufficient", monthCount: 0 });
  assert.deepEqual(compareCommercialMonths(new Map([["2026-12", 189]]), "2026-12"), { status: "insufficient", monthCount: 0 });
  assert.deepEqual(compareCommercialMonths(new Map([["2026-11", 150], ["2026-12", 189]]), "2026-12"), {
    status: "insufficient", monthCount: 1,
  });
});

test("equal totals are reported as a tie instead of a fabricated best and worst month", () => {
  assert.deepEqual(compareCommercialMonths(new Map([["2026-10", 189], ["2026-11", 189]]), "2026-12"), {
    status: "tie", monthCount: 2, total: 189,
  });
});

test("zero movement and future months do not distort the extremes", () => {
  assert.deepEqual(compareCommercialMonths(new Map([
    ["2026-08", 0], ["2026-09", 80], ["2026-10", 250], ["2026-11", 80],
    ["2026-12", 1], ["2027-01", 1000],
  ]), "2026-12"), {
    status: "compared", monthCount: 3,
    best: { month: "2026-10", total: 250 },
    worst: { month: "2026-11", total: 80 },
  });
});

test("ranking uses only the supplied seller or team history without mixing scopes", () => {
  const sellerA = new Map([["2026-10", 40], ["2026-11", 120]]);
  const sellerB = new Map([["2026-10", 300], ["2026-11", 10]]);
  assert.deepEqual(compareCommercialMonths(sellerA, "2026-12"), {
    status: "compared", monthCount: 2, best: { month: "2026-11", total: 120 }, worst: { month: "2026-10", total: 40 },
  });
  assert.deepEqual(compareCommercialMonths(sellerB, "2026-12"), {
    status: "compared", monthCount: 2, best: { month: "2026-10", total: 300 }, worst: { month: "2026-11", total: 10 },
  });
  assert.deepEqual([...sellerA], [["2026-10", 40], ["2026-11", 120]]);
});

test("a month closes at Fortaleza midnight, including the year boundary", () => {
  const history = new Map([["2026-11", 80], ["2026-12", 189]]);
  const before = getCommercialCurrentMonth(new Date("2027-01-01T02:59:59Z"));
  const after = getCommercialCurrentMonth(new Date("2027-01-01T03:00:00Z"));
  assert.equal(before, "2026-12");
  assert.equal(after, "2027-01");
  assert.equal(compareCommercialMonths(history, before).status, "insufficient");
  assert.deepEqual(compareCommercialMonths(history, after), {
    status: "compared", monthCount: 2, best: { month: "2026-12", total: 189 }, worst: { month: "2026-11", total: 80 },
  });
});

test("malformed months and invalid totals expose an error", () => {
  assert.throws(() => compareCommercialMonths(new Map(), "2026-13"), /Mês de referência inválido/);
  for (const total of [NaN, Infinity, -1]) {
    assert.throws(() => compareCommercialMonths(new Map([["2026-11", total]]), "2026-12"), /Total mensal inválido/);
  }
  assert.throws(() => compareCommercialMonths(new Map([["2026-00", 15]]), "2026-12"), /Total mensal inválido/);
});
