import { hasSupervisorAccess } from "../roles.js";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const userIdSchema = z.uuid();
const roleSchema = z.enum(["VENDEDOR", "SUPERVISOR", "ASSISTENTE"]);
const createUserSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(1024),
  display_name: z.string().trim().min(1).max(200),
  nome: z.string().trim().min(1).max(200).nullable().optional(),
  role: roleSchema,
  can_access_next_route_dashboard: z.boolean().optional(),
  supervisor_id: z.uuid().nullable().optional(),
  vendedor_id: z.uuid().nullable().optional(),
}).strict();

const updateProfileSchema = z.object({
  display_name: z.string().trim().min(1).max(200),
  nome: z.string().trim().min(1).max(200).nullable(),
  supervisor_id: z.uuid().nullable(),
  vendedor_id: z.uuid().nullable(),
  can_access_next_route_dashboard: z.boolean().optional(),
  email: z.string().trim().email().max(320).nullable().optional(),
  password: z.string().min(1).max(1024).nullable().optional(),
}).strict();

const ensureManageAccess = async (request: Parameters<typeof requireAuthenticatedUser>[0], reply: Parameters<typeof requireAuthenticatedUser>[1], database: Pool) => {
  const account = await requireAuthenticatedUser(request, reply, database);
  if (!account) return null;
  if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
    reply.code(403).send({ code: "SETTINGS_USER_MANAGEMENT_FORBIDDEN", message: "Apenas supervisores e assistentes podem gerenciar contas." });
    return null;
  }
  return account;
};

const profileProjection = `
  SELECT p.id, p.user_id, p.role::text AS role, p.display_name, p.nome,
         p.can_access_next_route_dashboard, p.supervisor_id, p.vendedor_id,
         CASE WHEN supervisor.id IS NULL THEN NULL
              ELSE jsonb_build_object('id', supervisor.id, 'display_name', supervisor.display_name)
         END AS supervisor,
         CASE WHEN vendor.id IS NULL THEN NULL
              ELSE jsonb_build_object('id', vendor.id, 'display_name', vendor.display_name)
         END AS vendedor
  FROM public.profiles p
  LEFT JOIN public.profiles supervisor ON supervisor.id = p.supervisor_id
  LEFT JOIN public.profiles vendor ON vendor.id = p.vendedor_id
`;

type ProfileUpdateResult =
  | { kind: "admin-protected" }
  | { kind: "invalid-link"; code: string; message: string }
  | { kind: "missing-user" }
  | { kind: "updated"; data: Record<string, unknown> }
  | null;

const validateProfileLinks = async (
  client: PoolClient,
  role: string,
  supervisorId: string | null,
  vendorId: string | null,
) => {
  if (role === "VENDEDOR") {
    if (!supervisorId || vendorId) return { code: "INVALID_VENDOR_PROFILE", message: "Vendedor precisa estar vinculado a um supervisor." };
    const supervisor = await client.query(
      `SELECT 1 FROM public.profiles
       WHERE id = $1::uuid AND role IN ('SUPERVISOR', 'ADMIN') AND is_inactive = false AND deleted_at IS NULL
       FOR KEY SHARE`,
      [supervisorId],
    );
    if (supervisor.rowCount !== 1) return { code: "SUPERVISOR_NOT_FOUND", message: "O supervisor selecionado não existe ou não está ativo." };
  } else if (supervisorId || vendorId) {
    return { code: "INVALID_PROFILE_LINKS", message: "Supervisores e assistentes não podem ter vínculo hierárquico de vendedor." };
  }
  return null;
};

const profileById = async (client: PoolClient, profileId: string) => {
  const result = await client.query<Record<string, unknown>>(
    `${profileProjection} WHERE p.id = $1::uuid`,
    [profileId],
  );
  return result.rows[0] ?? null;
};

export const registerSettingsUserRoutes = (app: FastifyInstance, database: Pool) => {
  app.get("/api/settings/profiles", async (request, reply) => {
    const account = await ensureManageAccess(request, reply, database);
    if (!account) return;
    const result = await database.query<Record<string, unknown>>(
      `${profileProjection}
       ORDER BY lower(coalesce(p.display_name, p.nome, '')), p.id`,
    );
    return reply.send({ profiles: result.rows });
  });

  app.get("/api/settings/users/emails", async (request, reply) => {
    const account = await ensureManageAccess(request, reply, database);
    if (!account) return;
    const query = z.object({ ids: z.string().min(1).max(20_000) }).strict().safeParse(request.query);
    if (!query.success) return reply.code(400).send({ code: "INVALID_USER_EMAIL_QUERY", message: "Informe os identificadores de usuário para consultar e-mails." });
    const ids = [...new Set(query.data.ids.split(","))];
    if (ids.length > 500 || ids.some((id) => !userIdSchema.safeParse(id).success)) {
      return reply.code(400).send({ code: "INVALID_USER_EMAIL_IDS", message: "A lista de identificadores é inválida ou excede 500 contas." });
    }
    const result = await database.query<{ id: string; email: string }>(
      "SELECT id, email FROM public.app_users WHERE id = ANY($1::uuid[])",
      [ids],
    );
    const emails = Object.fromEntries(result.rows.map(({ id, email }) => [id, email]));
    const missingIds = ids.filter((id) => !(id in emails));
    if (missingIds.length > 0) {
      return reply.code(409).send({ code: "USER_EMAILS_INCOMPLETE", message: "Uma ou mais contas associadas aos perfis não foram encontradas.", details: { missingIds } });
    }
    return reply.send({ emails });
  });

  app.get("/api/settings/users/:userId/history", async (request, reply) => {
    const account = await ensureManageAccess(request, reply, database);
    if (!account) return;
    const parsed = userIdSchema.safeParse((request.params as { userId?: unknown }).userId);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_USER_ID", message: "Identificador de usuário inválido." });
    const result = await database.query<{ visits: string; aceite_digital: string }>(
      `SELECT
         (SELECT count(*)::text FROM public.visits WHERE assigned_to_user_id = $1::uuid) AS visits,
         (SELECT count(*)::text FROM public.aceite_digital WHERE vendor_user_id = $1::uuid) AS aceite_digital`,
      [parsed.data],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`History snapshot query returned no result for user ${parsed.data}`);
    const visits = Number(row.visits);
    const aceiteDigital = Number(row.aceite_digital);
    return reply.send({ visits, aceiteDigital, hasHistory: visits > 0 || aceiteDigital > 0 });
  });

  app.post("/api/settings/users", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await ensureManageAccess(request, reply, database);
    if (!account) return;
    const parsed = createUserSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: "INVALID_USER_CREATE", message: "Os dados da nova conta são inválidos.", issues: parsed.error.issues.map(({ path, code }) => ({ path, code })) });
    }

    try {
      const passwordHash = await bcrypt.hash(parsed.data.password, 12);
      const profile = await withTransaction(database, async (client) => {
        const payload = parsed.data;
        const supervisorId = payload.role === "VENDEDOR" ? payload.supervisor_id ?? null : null;
        const vendorId = payload.role === "VENDEDOR" ? payload.vendedor_id ?? null : null;
        const linkError = await validateProfileLinks(client, payload.role, supervisorId, vendorId);
        if (linkError) return { kind: "invalid-link" as const, ...linkError };

        const user = await client.query<{ id: string; email: string }>(
          `INSERT INTO public.app_users (id, email, password_hash, email_confirmed_at, created_at)
           VALUES (gen_random_uuid(), $1, $2, now(), now())
           RETURNING id, email`,
          [payload.email, passwordHash],
        );
        const createdUser = user.rows[0];
        if (!createdUser) throw new Error("New account insert returned no user row");
        const insertedProfile = await client.query<{ id: string }>(
          `INSERT INTO public.profiles
             (user_id, role, display_name, nome, can_access_next_route_dashboard, supervisor_id, vendedor_id, is_inactive)
           VALUES ($1::uuid, $2::user_role, $3, $4, $5, $6::uuid, $7::uuid, false)
           RETURNING id`,
          [createdUser.id, payload.role, payload.display_name, payload.nome ?? payload.display_name,
            payload.role === "VENDEDOR" ? payload.can_access_next_route_dashboard ?? false : false,
            supervisorId, vendorId],
        );
        const inserted = insertedProfile.rows[0];
        if (!inserted) throw new Error(`New account ${createdUser.id} did not receive a profile`);
        const data = await profileById(client, inserted.id);
        if (!data) throw new Error(`New profile ${inserted.id} disappeared before response`);
        await writeAudit(client, account, "profiles", "INSERT", inserted.id, null, data);
        return { kind: "created" as const, data };
      });
      if (profile.kind === "invalid-link") return reply.code(400).send({ code: profile.code, message: profile.message });
      return reply.code(201).send({ profile: profile.data });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
        return reply.code(409).send({ code: "USER_EMAIL_ALREADY_EXISTS", message: "Já existe uma conta com este e-mail." });
      }
      throw error;
    }
  });

  app.patch("/api/settings/profiles/:profileId", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await ensureManageAccess(request, reply, database);
    if (!account) return;
    const profileId = userIdSchema.safeParse((request.params as { profileId?: unknown }).profileId);
    if (!profileId.success) return reply.code(400).send({ code: "INVALID_PROFILE_ID", message: "Identificador de perfil inválido." });
    const parsed = updateProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: "INVALID_PROFILE_UPDATE", message: "Os dados do perfil são inválidos.", issues: parsed.error.issues.map(({ path, code }) => ({ path, code })) });
    }

    const passwordHash = parsed.data.password ? await bcrypt.hash(parsed.data.password, 12) : null;
    let updated: ProfileUpdateResult;
    try {
      updated = await withTransaction<ProfileUpdateResult>(database, async (client) => {
      const currentResult = await client.query<{ user_id: string; role: string; display_name: string | null; nome: string | null; supervisor_id: string | null; vendedor_id: string | null; can_access_next_route_dashboard: boolean }>(
        `SELECT user_id, role::text AS role, display_name, nome, supervisor_id, vendedor_id, can_access_next_route_dashboard
         FROM public.profiles WHERE id = $1::uuid AND deleted_at IS NULL FOR UPDATE`,
        [profileId.data],
      );
      const current = currentResult.rows[0];
      if (!current) return null;
      if (current.role === "ADMIN" && account.role !== "ADMIN") return { kind: "admin-protected" as const };
      const payload = parsed.data;
      const supervisorId = current.role === "VENDEDOR" ? payload.supervisor_id : null;
      const vendorId = current.role === "VENDEDOR" ? payload.vendedor_id : null;
      const linkError = await validateProfileLinks(client, current.role, supervisorId, vendorId);
      if (linkError) return { kind: "invalid-link" as const, ...linkError };
      if ((payload.email || payload.password) && !current.user_id) return { kind: "missing-user" as const };

      const changed = current.display_name !== payload.display_name
        || current.nome !== payload.nome
        || current.supervisor_id !== supervisorId
        || current.vendedor_id !== vendorId
        || (current.role === "VENDEDOR" && payload.can_access_next_route_dashboard !== undefined
          && current.can_access_next_route_dashboard !== payload.can_access_next_route_dashboard);
      if (changed) {
        await client.query(
          `UPDATE public.profiles
           SET display_name = $2, nome = $3, supervisor_id = $4::uuid, vendedor_id = $5::uuid,
               can_access_next_route_dashboard = CASE WHEN role = 'VENDEDOR' THEN coalesce($6::boolean, can_access_next_route_dashboard) ELSE false END,
               updated_at = now()
           WHERE id = $1::uuid`,
          [profileId.data, payload.display_name, payload.nome, supervisorId, vendorId,
            payload.can_access_next_route_dashboard ?? null],
        );
      }
      if (payload.email || payload.password) {
        if (!current.user_id) throw new Error(`Validated profile ${profileId.data} lost its linked account`);
        const userResult = await client.query<{ email: string }>(
          "SELECT email FROM public.app_users WHERE id = $1::uuid FOR UPDATE",
          [current.user_id],
        );
        const user = userResult.rows[0];
        if (!user) throw new Error(`Profile ${profileId.data} references missing account ${current.user_id}`);
        const email = payload.email ?? user.email;
        const emailChanged = payload.email !== undefined && payload.email !== null && email !== user.email;
        const passwordChanged = Boolean(payload.password);
        if (emailChanged || passwordChanged) {
          await client.query(
            `UPDATE public.app_users
             SET email = $2,
                 email_confirmed_at = CASE WHEN $3::boolean THEN now() ELSE email_confirmed_at END,
                 password_hash = coalesce($4, password_hash)
             WHERE id = $1::uuid`,
            [current.user_id, email, emailChanged, passwordHash],
          );
        }
        if (payload.password) {
          await client.query(
            "UPDATE public.app_sessions SET revoked_at = now() WHERE user_id = $1::uuid AND revoked_at IS NULL",
            [current.user_id],
          );
        }
        if (emailChanged || passwordChanged) {
          await writeAudit(
            client,
            account,
            "app_users",
            "UPDATE",
            current.user_id,
            { email: user.email },
            { email, password_changed: passwordChanged },
          );
        }
      }
      const data = await profileById(client, profileId.data);
      if (!data) throw new Error(`Profile ${profileId.data} disappeared after update`);
      if (changed) {
        await writeAudit(client, account, "profiles", "UPDATE", profileId.data, current, data);
      }
      return { kind: "updated" as const, data };
      });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
        return reply.code(409).send({ code: "USER_EMAIL_ALREADY_EXISTS", message: "Já existe uma conta com este e-mail." });
      }
      throw error;
    }
    if (!updated) return reply.code(404).send({ code: "PROFILE_NOT_FOUND", message: "Perfil não encontrado." });
    if (updated.kind === "admin-protected") return reply.code(403).send({ code: "ADMIN_PROFILE_PROTECTED", message: "Somente administradores podem editar os dados de uma conta ADMIN." });
    if (updated.kind === "invalid-link") return reply.code(400).send({ code: updated.code, message: updated.message });
    if (updated.kind === "missing-user") return reply.code(409).send({ code: "PROFILE_USER_MISSING", message: "O perfil não possui uma conta vinculada para atualizar credenciais." });
    return reply.send({ profile: updated.data });
  });

};
