export class NativeApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: unknown;

  constructor(message: string, status: number, code: string | null, details: unknown) {
    super(message);
    this.name = "NativeApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

type ApiErrorPayload = {
  code?: unknown;
  message?: unknown;
  details?: unknown;
};

const requestNativeApi = async <T>(path: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", body?: unknown): Promise<T> => {
  if (!path.startsWith("/api/")) throw new Error(`Native API path must start with /api/: ${path}`);

  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 204) {
    if (method === "DELETE" || (method === "POST" && path === "/api/auth/logout")) return undefined as T;
    throw new Error(`Native API returned an empty response for ${path} (HTTP 204)`);
  }

  const responseText = await response.text();
  let payload: unknown = null;
  if (responseText) {
    try {
      payload = JSON.parse(responseText) as unknown;
    } catch (error) {
      throw new Error(`Native API returned invalid JSON for ${path} (HTTP ${response.status}): ${String(error)}`);
    }
  }

  if (!response.ok) {
    const errorPayload = typeof payload === "object" && payload !== null ? payload as ApiErrorPayload : null;
    const code = typeof errorPayload?.code === "string" ? errorPayload.code : null;
    const message = typeof errorPayload?.message === "string"
      ? errorPayload.message
      : `Native API request failed for ${path} with HTTP ${response.status}`;
    throw new NativeApiError(message, response.status, code, errorPayload?.details);
  }
  if (payload === null) throw new Error(`Native API returned an empty response for ${path} (HTTP ${response.status})`);
  return payload as T;
};

export const getNativeApi = <T>(path: string): Promise<T> => requestNativeApi<T>(path, "GET");

export const postNativeApi = <T>(path: string, body?: unknown): Promise<T> =>
  requestNativeApi<T>(path, "POST", body);

export const putNativeApi = <T>(path: string, body: unknown): Promise<T> =>
  requestNativeApi<T>(path, "PUT", body);

export const patchNativeApi = <T>(path: string, body: unknown): Promise<T> =>
  requestNativeApi<T>(path, "PATCH", body);

export const deleteNativeApi = (path: string, body?: unknown): Promise<void> =>
  requestNativeApi<void>(path, "DELETE", body);
