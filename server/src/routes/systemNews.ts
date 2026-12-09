import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const adminEmail = "daniel.rocha@odontoart.com";
const pageSize = 10;
const publicationTypes = ["MELHORIA", "ATUALIZACAO", "CORRECAO", "MANUTENCAO", "AVISO"] as const;
const roles = ["SUPERVISOR", "ASSISTENTE", "VENDEDOR"] as const;
const idSchema = z.uuid();

const pageSchema = z.object({
  filters: z.object({
    from: z.iso.date().or(z.literal("")),
    to: z.iso.date().or(z.literal("")),
    modulo: z.string().trim().max(100),
    tipo: z.string().trim().max(30),
    ativo: z.enum(["TODOS", "ATIVO", "INATIVO"]),
    search: z.string().trim().max(200),
  }).strict(),
  page: z.number().int().min(1).max(100_000),
}).strict();

const publicationSchema = z.object({
  titulo: z.string().trim().min(1).max(500),
  descricao: z.string().trim().min(1).max(100_000),
  tipo: z.enum(publicationTypes),
  modulo: z.string().trim().min(1).max(100),
  roles_permitidos: z.array(z.enum(roles)).min(1).max(roles.length),
  data_publicacao: z.iso.datetime(),
  ativo: z.boolean(),
}).strict();

const updatePublicationSchema = publicationSchema.partial().strict().refine(
  (value) => Object.keys(value).length > 0,
  "Informe ao menos um campo para atualizar.",
);

const getAdminSession = async (database: Pool, userId: string) => {
  const result = await database.query<{ id: string }>(
    `SELECT id
     FROM public.system_news_admin_sessions
     WHERE user_id = $1::uuid
       AND revoked_at IS NULL
       AND expires_at > now()
     ORDER BY expires_at DESC
     LIMIT 1`,
    [userId],
  );
  return result.rows[0] ?? null;
};

const requireAdminSession = async (client: PoolClient, userId: string, email: string) => {
  if (email.toLowerCase() !== adminEmail) return false;
  const result = await client.query<{ id: string }>(
    `SELECT id
     FROM public.system_news_admin_sessions
     WHERE user_id = $1::uuid
       AND revoked_at IS NULL
       AND expires_at > now()
     ORDER BY expires_at DESC
     LIMIT 1
     FOR UPDATE`,
    [userId],
  );
  const session = result.rows[0];
  if (!session) return false;
  await client.query(
    "UPDATE public.system_news_admin_sessions SET last_used_at = now() WHERE id = $1::uuid",
    [session.id],
  );
  return true;
};

const parseId = (value: unknown) => idSchema.safeParse(value);

export const registerSystemNewsRoutes = (app: FastifyInstance, database: Pool) => {
  app.post("/api/system-news/page", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const parsed = pageSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_SYSTEM_NEWS_FILTERS",
        message: "Os filtros e a página de novidades são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const { filters, page } = parsed.data;
    const conditions: string[] = [
      `($1::boolean OR (n.ativo AND ($2 = ANY(n.roles_permitidos) OR ($2 = 'ADMIN' AND 'SUPERVISOR' = ANY(n.roles_permitidos)))))`,
    ];
    const values: unknown[] = [
      account.email.toLowerCase() === adminEmail && Boolean(await getAdminSession(database, account.id)),
      account.role,
    ];
    const addFilter = (condition: (placeholder: string) => string, value: unknown) => {
      values.push(value);
      conditions.push(condition(`$${values.length}`));
    };

    if (filters.from) addFilter((placeholder) => `n.data_publicacao >= (${placeholder}::date AT TIME ZONE 'UTC')`, filters.from);
    if (filters.to) addFilter((placeholder) => `n.data_publicacao < ((${placeholder}::date + interval '1 day') AT TIME ZONE 'UTC')`, filters.to);
    if (filters.modulo && filters.modulo !== "TODOS") addFilter((placeholder) => `n.modulo = ${placeholder}`, filters.modulo);
    if (filters.tipo && filters.tipo !== "TODOS") addFilter((placeholder) => `n.tipo = ${placeholder}`, filters.tipo);
    if (filters.ativo !== "TODOS") addFilter((placeholder) => `n.ativo = ${placeholder}::boolean`, filters.ativo === "ATIVO");
    if (filters.search) addFilter((placeholder) => `(strpos(lower(n.titulo), lower(${placeholder})) > 0 OR strpos(lower(n.descricao), lower(${placeholder})) > 0)`, filters.search);

    values.push(pageSize, (page - 1) * pageSize, account.id);
    const limitPlaceholder = `$${values.length - 2}`;
    const offsetPlaceholder = `$${values.length - 1}`;
    const userIdPlaceholder = `$${values.length}`;
    const result = await database.query<{ count: string; rows: unknown[] }>(
      `WITH filtered AS MATERIALIZED (
         SELECT n.*,
                EXISTS (
                  SELECT 1 FROM public.system_news_reads r
                  WHERE r.update_id = n.id AND r.user_id = ${userIdPlaceholder}::uuid
                ) AS is_read
         FROM public.system_news n
         WHERE ${conditions.join(" AND ")}
       ), page_rows AS (
         SELECT * FROM filtered
         ORDER BY data_publicacao DESC, created_at DESC
         LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}
       )
       SELECT (SELECT count(*)::text FROM filtered) AS count,
              coalesce(jsonb_agg(
                (to_jsonb(page_rows) - 'is_read') || jsonb_build_object('isRead', page_rows.is_read)
                ORDER BY page_rows.data_publicacao DESC, page_rows.created_at DESC
              ), '[]'::jsonb) AS rows
       FROM page_rows`,
      values,
    );
    const pageResult = result.rows[0];
    if (!pageResult) throw new Error("System news page query returned no result row");
    return reply.send({ rows: pageResult.rows, count: Number(pageResult.count) });
  });

  app.post("/api/system-news/admin-access", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (account.email.toLowerCase() !== adminEmail) {
      return reply.code(403).send({ code: "SYSTEM_NEWS_ADMIN_FORBIDDEN", message: "Acesso administrativo não autorizado." });
    }
    const parsed = z.object({ password: z.string().min(1).max(1024) }).strict().safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: "INVALID_SYSTEM_NEWS_ADMIN_ACCESS", message: "A senha administrativa é inválida." });
    }

    const authorization = await withTransaction(database, async (client) => {
      const secret = await client.query<{ password_hash: string }>(
        `SELECT password_hash
         FROM public.system_news_admin_secrets
         WHERE id = true AND is_active
         FOR SHARE`,
      );
      const row = secret.rows[0];
      if (!row) return { kind: "secret-missing" as const };
      if (!(await bcrypt.compare(parsed.data.password.trim(), row.password_hash))) return { kind: "invalid-password" as const };

      await client.query(
        `UPDATE public.system_news_admin_sessions
         SET revoked_at = now()
         WHERE user_id = $1::uuid AND revoked_at IS NULL AND expires_at > now()`,
        [account.id],
      );
      await client.query(
        "DELETE FROM public.system_news_admin_sessions WHERE user_id = $1::uuid AND expires_at <= now()",
        [account.id],
      );
      await client.query(
        `INSERT INTO public.system_news_admin_sessions (user_id, expires_at)
         VALUES ($1::uuid, now() + interval '2 hours')`,
        [account.id],
      );
      return { kind: "authorized" as const };
    });

    if (authorization.kind === "secret-missing") {
      return reply.code(503).send({ code: "SYSTEM_NEWS_ADMIN_SECRET_MISSING", message: "A credencial administrativa de Novidades não está configurada no banco." });
    }
    if (authorization.kind === "invalid-password") {
      return reply.code(401).send({ code: "SYSTEM_NEWS_INVALID_ADMIN_PASSWORD", message: "Senha administrativa inválida." });
    }
    return reply.send({ authorized: true });
  });

  app.get("/api/system-news/notifications", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const result = await database.query<{ notifications: unknown[]; total_unread: string }>(
      `WITH eligible AS MATERIALIZED (
         SELECT n.id, n.titulo, n.descricao, n.tipo, n.modulo, n.data_publicacao, n.created_at
         FROM public.system_news n
         WHERE n.ativo
           AND n.data_publicacao <= now()
           AND ($1 = ANY(n.roles_permitidos) OR ($1 = 'ADMIN' AND 'SUPERVISOR' = ANY(n.roles_permitidos)))
           AND NOT EXISTS (
             SELECT 1 FROM public.system_news_reads r
             WHERE r.update_id = n.id AND r.user_id = $2::uuid
           )
       ), latest AS (
         SELECT * FROM eligible
         ORDER BY data_publicacao DESC, created_at DESC
         LIMIT 5
       )
       SELECT coalesce((
                SELECT jsonb_agg(jsonb_build_object(
                  'id', latest.id,
                  'title', latest.titulo,
                  'descriptionPreview', left(regexp_replace(regexp_replace(latest.descricao, '<[^>]+>', ' ', 'g'), '\\s+', ' ', 'g'), 180),
                  'type', latest.tipo,
                  'module', latest.modulo,
                  'publishedAt', latest.data_publicacao,
                  'isRead', false
                ) ORDER BY latest.data_publicacao DESC, latest.created_at DESC)
                FROM latest
              ), '[]'::jsonb) AS notifications,
              (SELECT count(*)::text FROM eligible) AS total_unread`,
      [account.role, account.id],
    );
    const row = result.rows[0];
    if (!row) throw new Error("System news notifications query returned no result row");
    return reply.send({ notifications: row.notifications, totalUnread: Number(row.total_unread) });
  });

  app.post("/api/system-news/:id/read", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const parsed = parseId((request.params as { id?: unknown }).id);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_SYSTEM_NEWS_ID", message: "Identificador da publicação inválido." });

    const marked = await database.query(
      `INSERT INTO public.system_news_reads (update_id, user_id)
       SELECT n.id, $2::uuid
       FROM public.system_news n
       WHERE n.id = $1::uuid
         AND n.ativo
         AND n.data_publicacao <= now()
         AND ($3 = ANY(n.roles_permitidos) OR ($3 = 'ADMIN' AND 'SUPERVISOR' = ANY(n.roles_permitidos)))
       ON CONFLICT (update_id, user_id) DO UPDATE SET read_at = now()
       RETURNING id`,
      [parsed.data, account.id, account.role],
    );
    if (marked.rowCount !== 1) {
      return reply.code(403).send({ code: "SYSTEM_NEWS_READ_FORBIDDEN", message: "Esta publicação não está disponível para sua conta." });
    }
    return reply.send({ marked: true });
  });

  app.post("/api/system-news", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const parsed = publicationSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: "INVALID_SYSTEM_NEWS_PUBLICATION", message: "Os dados da publicação são inválidos.", issues: parsed.error.issues.map(({ path, code }) => ({ path, code })) });
    }
    const publication = await withTransaction(database, async (client) => {
      if (!(await requireAdminSession(client, account.id, account.email))) return null;
      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO public.system_news
           (titulo, descricao, tipo, modulo, roles_permitidos, data_publicacao, ativo, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5::text[], $6::timestamptz, $7, $8::uuid, $8::uuid)
         RETURNING *`,
        [parsed.data.titulo, parsed.data.descricao, parsed.data.tipo, parsed.data.modulo, parsed.data.roles_permitidos, parsed.data.data_publicacao, parsed.data.ativo, account.id],
      );
      const row = inserted.rows[0];
      if (!row) throw new Error("System news insert returned no publication row");
      await writeAudit(client, account, "system_news", "INSERT", String(row.id), null, row);
      return row;
    });
    if (!publication) return reply.code(403).send({ code: "SYSTEM_NEWS_ADMIN_SESSION_REQUIRED", message: "Autorize o acesso administrativo para publicar novidades." });
    return reply.code(201).send({ data: publication });
  });

  app.patch("/api/system-news/:id", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const parsedId = parseId((request.params as { id?: unknown }).id);
    if (!parsedId.success) return reply.code(400).send({ code: "INVALID_SYSTEM_NEWS_ID", message: "Identificador da publicação inválido." });
    const parsed = updatePublicationSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: "INVALID_SYSTEM_NEWS_PUBLICATION", message: "Os dados da publicação são inválidos.", issues: parsed.error.issues.map(({ path, code }) => ({ path, code })) });
    }

    const publication = await withTransaction(database, async (client) => {
      if (!(await requireAdminSession(client, account.id, account.email))) return null;
      const previous = await client.query<Record<string, unknown>>(
        "SELECT * FROM public.system_news WHERE id = $1::uuid FOR UPDATE",
        [parsedId.data],
      );
      const oldRow = previous.rows[0];
      if (!oldRow) return { kind: "not-found" as const };

      const fields = Object.entries(parsed.data);
      const values: unknown[] = [parsedId.data, account.id];
      const assignments = fields.map(([field, value]) => {
        values.push(value);
        const cast = field === "roles_permitidos" ? "::text[]" : field === "data_publicacao" ? "::timestamptz" : "";
        return `${field} = $${values.length}${cast}`;
      });
      assignments.push("updated_by = $2::uuid", "updated_at = now()");
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE public.system_news SET ${assignments.join(", ")} WHERE id = $1::uuid RETURNING *`,
        values,
      );
      const row = updated.rows[0];
      if (!row) throw new Error(`Locked system news publication disappeared before update: ${parsedId.data}`);
      await writeAudit(client, account, "system_news", "UPDATE", parsedId.data, oldRow, row);
      return { kind: "updated" as const, row };
    });
    if (!publication) return reply.code(403).send({ code: "SYSTEM_NEWS_ADMIN_SESSION_REQUIRED", message: "Autorize o acesso administrativo para editar novidades." });
    if (publication.kind === "not-found") return reply.code(404).send({ code: "SYSTEM_NEWS_NOT_FOUND", message: "Publicação não encontrada." });
    return reply.send({ data: publication.row });
  });

  app.delete("/api/system-news/:id", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const parsed = parseId((request.params as { id?: unknown }).id);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_SYSTEM_NEWS_ID", message: "Identificador da publicação inválido." });
    const deleted = await withTransaction(database, async (client) => {
      if (!(await requireAdminSession(client, account.id, account.email))) return false;
      const previous = await client.query<Record<string, unknown>>(
        "DELETE FROM public.system_news WHERE id = $1::uuid RETURNING *",
        [parsed.data],
      );
      const row = previous.rows[0];
      if (!row) return null;
      await writeAudit(client, account, "system_news", "DELETE", parsed.data, row, null);
      return true;
    });
    if (deleted === false) return reply.code(403).send({ code: "SYSTEM_NEWS_ADMIN_SESSION_REQUIRED", message: "Autorize o acesso administrativo para excluir novidades." });
    if (deleted === null) return reply.code(404).send({ code: "SYSTEM_NEWS_NOT_FOUND", message: "Publicação não encontrada." });
    return reply.code(204).send();
  });
};
