import { postNativeApi } from "./nativeApi";

export type ErpSyncUnlockResult = {
  unlock_token: string;
  expires_at: string;
  ttl_minutes: number;
};

export type ErpSyncPreviewItem = {
  code: string;
  local_rows_count: number;
  sample_company: string | null;
  found_local: boolean;
};

export type ErpSyncPreviewResult = {
  normalized_codes: string[];
  total_codes: number;
  found_local_count: number;
  missing_local_count: number;
  found_local_codes: string[];
  missing_local_codes: string[];
  recommended_wave_limit: number;
  max_wave_limit: number;
  items: ErpSyncPreviewItem[];
};

export type ErpSyncExecuteItem = {
  code: string;
  status: "updated" | "no_changes" | "local_not_found" | "erp_not_found" | "no_mapped_fields" | "failed";
  updated_rows: number;
  changed_rows: number;
  fields: string[];
  field_details: Array<{
    field: string;
    from_values: Array<string | number | null>;
    to_value: string | number | null;
    changed: boolean;
    changed_rows: number;
  }>;
  changes: Array<{
    field: string;
    from_values: Array<string | number | null>;
    to_value: string | number | null;
    changed_rows: number;
  }>;
  message: string | null;
};

export type ErpSyncExecuteResult = {
  processed_count: number;
  next_offset: number;
  has_more: boolean;
  remaining_count: number;
  max_wave_limit: number;
  results: ErpSyncExecuteItem[];
  summary: {
    updated: number;
    no_changes: number;
    local_not_found: number;
    erp_not_found: number;
    no_mapped_fields: number;
    failed: number;
  };
};

export const unlockErpSyncSection = (releasePassword: string) =>
  postNativeApi<ErpSyncUnlockResult>("/api/erp-sync/unlock", { release_password: releasePassword });

export const lockErpSyncSection = (unlockToken: string) =>
  postNativeApi<{ revoked: boolean }>("/api/erp-sync/lock", { unlock_token: unlockToken });

export const previewErpSyncCodes = (payload: { unlockToken: string; codes: string[]; field?: string }) =>
  postNativeApi<ErpSyncPreviewResult>("/api/erp-sync/preview", {
    unlock_token: payload.unlockToken,
    codes: payload.codes,
  });

export const executeErpSyncWave = (payload: {
  unlockToken: string;
  codes: string[];
  offset: number;
  limit: number;
  field?: string;
}) => postNativeApi<ErpSyncExecuteResult>("/api/erp-sync/execute-wave", {
  unlock_token: payload.unlockToken,
  codes: payload.codes,
  offset: payload.offset,
  limit: payload.limit,
  ...(payload.field === undefined ? {} : { field: payload.field }),
});
