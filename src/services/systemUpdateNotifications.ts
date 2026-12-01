import { getNativeApi, postNativeApi } from "../lib/nativeApi";
import type { SystemUpdateNotificationsResult } from "../types/systemUpdateNotifications";

export const fetchSystemUpdateNotifications = () =>
  getNativeApi<SystemUpdateNotificationsResult>("/api/system-news/notifications");

export const markSystemUpdateAsRead = async (updateId: string) => {
  await postNativeApi<{ marked: true }>(`/api/system-news/${encodeURIComponent(updateId)}/read`);
};
