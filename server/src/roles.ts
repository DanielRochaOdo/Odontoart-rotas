// ADMIN inherits supervisor operations. Sync checks ADMIN explicitly.
export const hasSupervisorAccess = (role: string | null | undefined) =>
  role === "SUPERVISOR" || role === "ADMIN";
