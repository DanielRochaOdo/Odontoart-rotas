export type UserRole = "VENDEDOR" | "SUPERVISOR" | "ASSISTENTE" | "ADMIN";
export type ManagedUserRole = Exclude<UserRole, "ADMIN">;

export const hasSupervisorAccess = (role: string | null | undefined) =>
  role === "SUPERVISOR" || role === "ADMIN";

export const canAccessRoles = (role: UserRole | null, allowed: readonly UserRole[]) =>
  role !== null && (allowed.includes(role) || (role === "ADMIN" && allowed.includes("SUPERVISOR")));

export const ROLE_LABELS: Record<UserRole, string> = {
  VENDEDOR: "Vendedor",
  SUPERVISOR: "Supervisor",
  ASSISTENTE: "Assistente",
  ADMIN: "Admin",
};

export const ROLE_LEVEL: Record<UserRole, number> = {
  VENDEDOR: 1,
  ASSISTENTE: 2,
  SUPERVISOR: 3,
  ADMIN: 3,
};
