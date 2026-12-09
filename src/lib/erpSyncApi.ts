import { getNativeApi, postNativeApi } from "./nativeApi";
import type { SyncItem, SyncItemDetails, SyncRun, SyncScope, SyncStartRequest } from "../../server/src/erpSyncTypes";
export type { SyncItem, SyncItemDetails, SyncRun, SyncScope, SyncStartRequest } from "../../server/src/erpSyncTypes";

export const getSyncOverview = () => getNativeApi<{ scope: SyncScope; latest: SyncRun | null }>("/api/erp-sync/overview");
export const startErpSync = (request: SyncStartRequest) => postNativeApi<{ run: SyncRun }>("/api/erp-sync/runs", request);
export const getSyncRuns = (offset: number) => getNativeApi<{ runs: SyncRun[]; total: number }>(`/api/erp-sync/runs?limit=20&offset=${offset}`);
export const getSyncItems = (runId: string, offset: number) => getNativeApi<{ run: SyncRun; items: SyncItem[]; total: number }>(`/api/erp-sync/runs/${encodeURIComponent(runId)}/items?limit=20&offset=${offset}`);
export const getSyncItemDetails = (runId: string, itemId: string) => getNativeApi<{ item: SyncItem & { details: SyncItemDetails | null } }>(`/api/erp-sync/runs/${encodeURIComponent(runId)}/items/${encodeURIComponent(itemId)}`);
