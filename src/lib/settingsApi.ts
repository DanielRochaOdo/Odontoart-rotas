import { getNativeApi, patchNativeApi, postNativeApi } from "./nativeApi";
import type { ManagedUserRole, UserRole } from "../types/roles";

export type ManagedProfile = {
  id: string;
  user_id: string | null;
  role: UserRole;
  display_name: string | null;
  nome: string | null;
  can_access_next_route_dashboard: boolean;
  supervisor_id: string | null;
  vendedor_id: string | null;
  supervisor: { id: string; display_name: string | null } | null;
  vendedor: { id: string; display_name: string | null } | null;
};

export type ManagedUserHistorySnapshot = {
  visits: number;
  aceiteDigital: number;
  hasHistory: boolean;
};

type ProfileUpdate = {
  id: string;
  display_name: string;
  nome: string | null;
  can_access_next_route_dashboard?: boolean;
  supervisor_id: string | null;
  vendedor_id: string | null;
  email?: string | null;
  password?: string | null;
};

export const fetchManagedProfiles = async () => {
  const result = await getNativeApi<{ profiles: ManagedProfile[] }>("/api/settings/profiles");
  return result.profiles;
};

export const updateManagedProfile = async ({ id, ...payload }: ProfileUpdate) => {
  const result = await patchNativeApi<{ profile: ManagedProfile }>(
    `/api/settings/profiles/${encodeURIComponent(id)}`,
    payload,
  );
  return result.profile;
};

export const createManagedUser = async (payload: {
  email: string;
  password: string;
  display_name: string;
  nome?: string | null;
  role: ManagedUserRole;
  can_access_next_route_dashboard?: boolean;
  supervisor_id?: string | null;
  vendedor_id?: string | null;
}) => {
  const result = await postNativeApi<{ profile: ManagedProfile }>("/api/settings/users", payload);
  return result.profile;
};

export const fetchManagedUserHistorySnapshot = (userId: string) =>
  getNativeApi<ManagedUserHistorySnapshot>(`/api/settings/users/${encodeURIComponent(userId)}/history`);

export const fetchManagedUserEmails = async (userIds: string[]) => {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (ids.length === 0) return {} as Record<string, string>;
  const query = new URLSearchParams({ ids: ids.join(",") });
  const result = await getNativeApi<{ emails: Record<string, string> }>(`/api/settings/users/emails?${query.toString()}`);
  return result.emails;
};
