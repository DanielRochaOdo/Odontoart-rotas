import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { canAccessRoles, hasSupervisorAccess, type UserRole } from "../src/types/roles";

// In-memory PostgreSQL; no production connection or environment variables.
const db = new PGlite();
try {
  await db.exec(`
    CREATE ROLE app_runtime NOSUPERUSER NOCREATEROLE;
    CREATE TYPE public.user_role AS ENUM ('VENDEDOR', 'SUPERVISOR', 'ASSISTENTE');
    CREATE TABLE public.profiles (
      id integer PRIMARY KEY, role public.user_role NOT NULL,
      display_name text, supervisor_id integer, vendedor_id integer
    );
    CREATE TABLE public.erp_sync_unlock_sessions (revoked_at timestamptz);
    INSERT INTO public.profiles VALUES (1, 'SUPERVISOR', 'Supervisor', NULL, NULL);
    INSERT INTO public.erp_sync_unlock_sessions VALUES (NULL);
    GRANT USAGE ON SCHEMA public TO app_runtime;
    GRANT SELECT, INSERT, UPDATE ON public.profiles TO app_runtime;
  `);
  const migration = await readFile(new URL("../server/migrations/019_admin_role.sql", import.meta.url), "utf8");
  await db.exec(`BEGIN; ${migration} COMMIT;`);
  assert.equal((await db.query<{ active: number }>("SELECT count(*)::int AS active FROM erp_sync_unlock_sessions WHERE revoked_at IS NULL")).rows[0].active, 0);

  await db.exec("SET ROLE app_runtime");
  await db.exec("INSERT INTO profiles VALUES (2, 'ASSISTENTE', 'Assistant', NULL, NULL)");
  const denied = (sql: string) => assert.rejects(db.exec(sql), (error: unknown) =>
    typeof error === "object" && error !== null && "code" in error && error.code === "42501");
  await denied("INSERT INTO profiles VALUES (3, 'ADMIN', 'Admin', NULL, NULL)");
  await denied("UPDATE profiles SET role = 'ADMIN' WHERE id = 1");

  await db.exec("RESET ROLE; UPDATE profiles SET role = 'ADMIN' WHERE id = 1");
  await db.exec("SET ROLE app_runtime; UPDATE profiles SET display_name = 'Administrator' WHERE id = 1");
  await denied("UPDATE profiles SET role = 'SUPERVISOR' WHERE id = 1");
  await db.exec("RESET ROLE");
  await assert.rejects(db.exec("UPDATE profiles SET supervisor_id = 2 WHERE id = 1"), (error: unknown) =>
    typeof error === "object" && error !== null && "code" in error && error.code === "23514");
  assert.equal((await db.query<{ role: string }>("SELECT role FROM profiles WHERE id = 1")).rows[0].role, "ADMIN");
  await db.exec("UPDATE profiles SET role = 'SUPERVISOR' WHERE id = 1");

  for (const role of ["ADMIN", "SUPERVISOR", "ASSISTENTE", "VENDEDOR"] as UserRole[]) {
    assert.equal(canAccessRoles(role, ["ADMIN"]), role === "ADMIN");
    assert.equal(hasSupervisorAccess(role), role === "SUPERVISOR" || role === "ADMIN");
  }
  assert.equal(canAccessRoles("ADMIN", ["SUPERVISOR"]), true);
  assert.equal(canAccessRoles("ADMIN", ["VENDEDOR"]), false);
  assert.equal(canAccessRoles(null, ["ADMIN"]), false);
  console.log("ADMIN: SQL assignment, runtime protection, constraints, session revocation and frontend permissions passed.");
} finally {
  await db.close();
}
