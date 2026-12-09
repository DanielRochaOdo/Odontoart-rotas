import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractOdontoartHistoricoReajustes,
  extractOdontoartPlanoValores,
  fetchEmpresaByEmpresaId,
  type OdontoartEmpresaResponseRow,
  type OdontoartHistoricoReajusteRow,
} from "../src/lib/odontoartEmpresaApi";

const row = (overrides: Partial<OdontoartHistoricoReajusteRow> = {}): OdontoartHistoricoReajusteRow => ({
  IdReajuste: 11622,
  CdPlano: 2,
  EmpresaReajuste: "0",
  EmpresaDataReajuste: "18/05/2020",
  EmpresaValorAnterior: "27,0000",
  EmpresaValorAtual: "27",
  ...overrides,
});

test("filters by CdPlano, preserving only codes 2, 18, 19 and 20", () => {
  const result = extractOdontoartHistoricoReajustes({ HistoricoReajuste: [
    row({ CdPlano: 118 }),
    ...[2, 18, 19, 20].map((code) => row({ CdPlano: String(code), IdReajuste: code })),
  ] });
  assert.deepEqual(result.map((item) => item.planoCodigo).sort((a, b) => a - b), [2, 18, 19, 20]);
  assert.equal(extractOdontoartHistoricoReajustes({ HistoricoReajuste: [row(), row({ CdPlano: 18 })] }).length, 2);
});

test("sorts by date descending, not price, with descending ID for the same date", () => {
  const source = [
    row({ IdReajuste: 1, EmpresaDataReajuste: "31/12/2024", EmpresaValorAtual: "100" }),
    row({ IdReajuste: 3, EmpresaDataReajuste: "01/02/2026", EmpresaValorAtual: "50" }),
    row({ IdReajuste: 4, EmpresaDataReajuste: "01/02/2026", EmpresaValorAtual: "49" }),
    row({ IdReajuste: 2, EmpresaDataReajuste: "25/01/2026", EmpresaValorAtual: "90" }),
  ];
  const result = extractOdontoartHistoricoReajustes({ HistoricoReajuste: source });
  assert.deepEqual(result.map((item) => item.id), [4, 3, 2, 1]);
  assert.deepEqual(source.map((item) => item.IdReajuste), [1, 3, 4, 2]);
  assert.equal(result[0].data, "2026-02-01");
});

test("parses Brazilian amounts, decimal points, percentages and zero without multiplying values", () => {
  const [sample, decimal] = extractOdontoartHistoricoReajustes({ HistoricoReajuste: [
    row({ IdReajuste: 2, EmpresaReajuste: "5,1250", EmpresaValorAnterior: "1.234,5678", EmpresaValorAtual: 1300.5 }),
    row({ IdReajuste: 1, EmpresaReajuste: 0, EmpresaValorAnterior: "0,0000", EmpresaValorAtual: "27.50" }),
  ] });
  assert.equal(sample.percentual, 5.125);
  assert.equal(sample.valorAnterior, 1234.5678);
  assert.equal(sample.valorAtual, 1300.5);
  assert.equal(decimal.percentual, 0);
  assert.equal(decimal.valorAnterior, 0);
  assert.equal(decimal.valorAtual, 27.5);
});

test("absent, null and empty history are legitimate empty responses", () => {
  for (const value of [undefined, null, []]) {
    assert.deepEqual(extractOdontoartHistoricoReajustes({ HistoricoReajuste: value }), []);
  }
});

test("invalid list, codes and duplicate IDs fail explicitly", () => {
  const invalid = (value: unknown) => ({ HistoricoReajuste: value }) as OdontoartEmpresaResponseRow;
  for (const value of [{}, "", [null], [row({ CdPlano: "plano 2" })], [row({ CdPlano: 2.5 })], [row(), row()]]) {
    assert.throws(() => extractOdontoartHistoricoReajustes(invalid(value)), /Histórico de reajustes inválido/);
  }
});

test("invalid financial values are not converted to zero or hidden", () => {
  for (const field of ["EmpresaReajuste", "EmpresaValorAnterior", "EmpresaValorAtual"] as const) {
    for (const value of ["", "abc", "2,5,6", null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalid = row({ [field]: value }) as OdontoartHistoricoReajusteRow;
      assert.throws(
        () => extractOdontoartHistoricoReajustes({ HistoricoReajuste: [invalid] }),
        new RegExp(`plano 2, reajuste 11622.*${field}`),
      );
    }
  }
});

test("rejects invalid calendar dates and accepts leap days", () => {
  for (const date of ["31/02/2026", "29/02/2025", "00/01/2026", "01/13/2026", "2026-01-01", ""]) {
    assert.throws(() => extractOdontoartHistoricoReajustes({ HistoricoReajuste: [row({ EmpresaDataReajuste: date })] }), /EmpresaDataReajuste/);
  }
  assert.equal(extractOdontoartHistoricoReajustes({ HistoricoReajuste: [row({ EmpresaDataReajuste: "29/02/2024" })] })[0].data, "2024-02-29");
});

test("company lookup retains history and does not change current plan prices", async (context) => {
  const company = {
    Id: 239,
    PrecoPlano: [{ Plano: 2, ValorTitular: "35,50", ValorDependente: "30,00" }],
    HistoricoReajuste: [row()],
  };
  context.mock.method(globalThis, "fetch", async (input: string) => {
    assert.equal(input, "/api/erp/empresa?empresaId=239");
    return Response.json({ payload: { dados: [company] } });
  });
  const response = await fetchEmpresaByEmpresaId("239");
  assert.ok(response);
  assert.equal(extractOdontoartHistoricoReajustes(response)[0].valorAtual, 27);
  assert.equal(extractOdontoartPlanoValores(response)[0].valorTitular, 35.5);
  assert.equal(extractOdontoartPlanoValores(response)[0].valorDependente, 30);
});
