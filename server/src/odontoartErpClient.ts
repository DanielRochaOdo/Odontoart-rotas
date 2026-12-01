const ODONTOART_EMPRESA_URL = "https://odontoart.s4e.com.br/api/empresa/BuscaEmpresas";

export class OdontoartErpError extends Error {
  constructor(
    message: string,
    readonly code: "ERP_REQUEST_TIMEOUT" | "ERP_CONNECTION_FAILED" | "ERP_UPSTREAM_ERROR" | "ERP_INVALID_RESPONSE",
    readonly status: 502 | 504,
    readonly upstreamStatus?: number,
  ) {
    super(message);
    this.name = "OdontoartErpError";
  }
}

export const fetchOdontoartCompany = async (token: string, companyCode: string) => {
  const url = new URL(ODONTOART_EMPRESA_URL);
  url.searchParams.set("token", token);
  url.searchParams.set("empresaId", companyCode);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", "Cache-Control": "no-store" },
      signal: AbortSignal.timeout(12_000),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new OdontoartErpError(
      timedOut ? "A consulta ao ERP excedeu o limite de 12 segundos." : "Não foi possível conectar ao ERP da Odontoart.",
      timedOut ? "ERP_REQUEST_TIMEOUT" : "ERP_CONNECTION_FAILED",
      timedOut ? 504 : 502,
    );
  }

  if (!response.ok) {
    throw new OdontoartErpError(
      "O ERP da Odontoart recusou ou não concluiu a consulta.",
      "ERP_UPSTREAM_ERROR",
      502,
      response.status,
    );
  }

  try {
    return await response.json() as unknown;
  } catch {
    throw new OdontoartErpError(
      "O ERP da Odontoart retornou uma resposta que não é JSON válido.",
      "ERP_INVALID_RESPONSE",
      502,
    );
  }
};
