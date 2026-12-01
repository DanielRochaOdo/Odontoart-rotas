import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { config } from "../config.js";

const SESSION_COOKIE = "odontoart_session";
const loginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(1024),
}).strict();

export type AuthenticatedAccount = {
  id: string;
  email: string;
  display_name: string | null;
  nome: string | null;
  role: string;
  is_inactive: boolean;
  profile_id: string | null;
  profile_created_at: Date | null;
  can_access_next_route_dashboard: boolean | null;
};

const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");

const setSessionCookie = (reply: FastifyReply, token: string) => {
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/api",
    httpOnly: true,
    secure: config.AUTH_COOKIE_SECURE,
    sameSite: "strict",
    maxAge: config.AUTH_SESSION_TTL_SECONDS,
  });
};

export const requireSameOrigin = (request: FastifyRequest, reply: FastifyReply) => {
  if (request.headers.origin !== config.APP_ORIGIN) {
    reply.code(403).send({ code: "ORIGIN_REJECTED", message: "A origem da solicitação não é permitida." });
    return false;
  }
  return true;
};

const accountBySession = async (database: Pool, token: string) => {
  const result = await database.query<AuthenticatedAccount>(
    `
      SELECT u.id,
             u.email,
             p.display_name,
             p.nome,
             p.role,
             p.is_inactive,
             p.id AS profile_id,
             p.created_at AS profile_created_at,
             p.can_access_next_route_dashboard
      FROM app_sessions s
      JOIN app_users u ON u.id = s.user_id
      LEFT JOIN profiles p ON p.user_id = u.id
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
    `,
    [tokenDigest(token)],
  );
  return result.rows[0] ?? null;
};

export const requireAuthenticatedUser = async (
  request: FastifyRequest,
  reply: FastifyReply,
  database: Pool,
): Promise<AuthenticatedAccount | null> => {
  const token = request.cookies[SESSION_COOKIE];
  if (!token) {
    reply.code(401).send({ code: "AUTHENTICATION_REQUIRED", message: "Entre na sua conta para continuar." });
    return null;
  }

  const account = await accountBySession(database, token);
  if (!account) {
    reply.clearCookie(SESSION_COOKIE, { path: "/api", httpOnly: true, secure: config.AUTH_COOKIE_SECURE, sameSite: "strict" });
    reply.code(401).send({ code: "SESSION_INVALID", message: "A sessão expirou. Entre novamente." });
    return null;
  }

  if (!account.profile_id) {
    reply.code(409).send({
      code: "PROFILE_NOT_CONFIGURED",
      message: "A conta não possui perfil de acesso configurado. Procure o administrador do sistema.",
    });
    return null;
  }

  if (account.is_inactive) {
    reply.code(403).send({ code: "ACCOUNT_INACTIVE", message: "A conta está inativa. Procure o administrador do sistema." });
    return null;
  }

  return account;
};

const sendAccount = (account: AuthenticatedAccount, reply: FastifyReply) => {
  if (!account.profile_id) {
    return reply.code(409).send({
      code: "PROFILE_NOT_CONFIGURED",
      message: "A conta não possui perfil de acesso configurado. Procure o administrador do sistema.",
    });
  }

  if (account.is_inactive) {
    return reply.code(403).send({
      code: "ACCOUNT_INACTIVE",
      message: "A conta está inativa. Procure o administrador do sistema.",
    });
  }

  return reply.send({
    session: {
      user: {
        id: account.id,
        email: account.email,
        user_metadata: { display_name: account.display_name, nome: account.nome },
      },
    },
    profile: {
      id: account.profile_id,
      user_id: account.id,
      role: account.role,
      display_name: account.display_name,
      nome: account.nome,
      is_inactive: account.is_inactive,
      can_access_next_route_dashboard: account.can_access_next_route_dashboard,
      created_at: account.profile_created_at,
    },
  });
};

export const registerAuthRoutes = (app: FastifyInstance, database: Pool) => {
  app.post("/api/auth/login", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;

    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: "INVALID_LOGIN_REQUEST", message: "E-mail ou senha em formato inválido." });
    }

    const { email, password } = parsed.data;
    const emailHash = createHash("sha256").update(email.toLowerCase()).digest("hex");
    const client = await database.connect();

    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [emailHash]);
      await client.query("DELETE FROM app_sessions WHERE expires_at < now() OR revoked_at < now() - interval '14 days'");
      await client.query("DELETE FROM auth_login_attempts WHERE window_started_at < now() - interval '1 day'");

      const attemptResult = await client.query<{ window_started_at: Date; failed_attempts: number }>(
        "SELECT window_started_at, failed_attempts FROM auth_login_attempts WHERE email_hash = $1 FOR UPDATE",
        [emailHash],
      );
      const attempt = attemptResult.rows[0];
      const withinWindow = attempt && Date.now() - new Date(attempt.window_started_at).getTime() < 15 * 60 * 1000;

      if (withinWindow && attempt.failed_attempts >= 8) {
        await client.query("COMMIT");
        return reply.code(429).send({
          code: "LOGIN_RATE_LIMITED",
          message: "Muitas tentativas de acesso. Aguarde 15 minutos antes de tentar novamente.",
        });
      }

      const result = await client.query<AuthenticatedAccount & { password_hash: string }>(
        `
          SELECT u.id,
                 u.email,
                 u.password_hash,
                 p.display_name,
                 p.nome,
                 p.role,
                 p.is_inactive,
                 p.id AS profile_id,
                 p.created_at AS profile_created_at,
                 p.can_access_next_route_dashboard
          FROM app_users u
          LEFT JOIN profiles p ON p.user_id = u.id
          WHERE lower(u.email) = lower($1)
        `,
        [email],
      );

      const account = result.rows[0];
      if (!account || !(await bcrypt.compare(password, account.password_hash))) {
        await client.query(
          `
            INSERT INTO auth_login_attempts (email_hash, window_started_at, failed_attempts)
            VALUES ($1, now(), 1)
            ON CONFLICT (email_hash) DO UPDATE
            SET failed_attempts = CASE
                  WHEN auth_login_attempts.window_started_at < now() - interval '15 minutes' THEN 1
                  ELSE auth_login_attempts.failed_attempts + 1
                END,
                window_started_at = CASE
                  WHEN auth_login_attempts.window_started_at < now() - interval '15 minutes' THEN now()
                  ELSE auth_login_attempts.window_started_at
                END
          `,
          [emailHash],
        );
        await client.query("COMMIT");
        return reply.code(401).send({ code: "INVALID_CREDENTIALS", message: "E-mail ou senha incorretos." });
      }

      await client.query("DELETE FROM auth_login_attempts WHERE email_hash = $1", [emailHash]);

      if (!account.profile_id || account.is_inactive) {
        await client.query("COMMIT");
        return sendAccount(account, reply);
      }

      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + config.AUTH_SESSION_TTL_SECONDS * 1000);
      await client.query(
        "INSERT INTO app_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)",
        [account.id, tokenDigest(token), expiresAt],
      );
      await client.query("COMMIT");

      setSessionCookie(reply, token);
      return sendAccount(account, reply);
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Login failed and its database transaction could not be rolled back");
      }
      throw error;
    } finally {
      client.release();
    }
  });

  app.get("/api/auth/session", async (request, reply) => {
    if (!request.cookies[SESSION_COOKIE]) {
      return reply.send({ session: null, profile: null });
    }

    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    return sendAccount(account, reply);
  });

  app.post("/api/auth/logout", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;

    const token = request.cookies[SESSION_COOKIE];
    if (token) {
      await database.query(
        "UPDATE app_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
        [tokenDigest(token)],
      );
    }

    reply.clearCookie(SESSION_COOKIE, { path: "/api", httpOnly: true, secure: config.AUTH_COOKIE_SECURE, sameSite: "strict" });
    return reply.code(204).send();
  });
};
