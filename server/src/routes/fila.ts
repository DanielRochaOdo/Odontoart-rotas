import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { withTransaction } from "../transaction.js";
import { fetchOdontoartCompany, OdontoartErpError } from "../odontoartErpClient.js";
import { resolveFilaDataContrato } from "../filaDataContrato.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const cutoff = "2026-06-02 00:00:00-03";
const stateSchema = z.enum(["PENDING_WAIT", "RELEASE_PENDING", "READY_AUTO", "RELEASED_MANUAL", "BLOCKED_MANUAL"]);
const settingsSchema = z.object({
  default_waiting_days: z.number().int().positive().max(3650),
  reminder_days: z.array(z.number().int().positive().max(3650)).max(30),
}).strict().refine((value) => new Set(value.reminder_days).size === value.reminder_days.length, "Os dias de aviso não podem se repetir.");
const actionSchema = z.object({
  empresa_id: z.uuid(),
  action: z.enum(["RELEASE_NOW", "SET_WAITING_DAYS", "BLOCK_DAYS", "UNBLOCK"]),
  waiting_days: z.number().int().positive().max(3650).nullable().optional(),
  block_days: z.number().int().positive().max(3650).nullable().optional(),
  reason: z.string().trim().max(2000).nullable().optional(),
}).strict();
const idParamsSchema = z.object({ id: z.uuid() }).strict();
const notificationQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) }).strict();
const controlQuerySchema = z.object({
  state: stateSchema.optional(),
  search: z.string().trim().max(200).optional(),
  searchMode: z.enum(["codigo", "empresa"]).optional(),
}).strict();
const reconcileSchema = z.object({ codigo: z.string().trim().min(1).max(100) }).strict();

const requireFilaManager = async (request: Parameters<typeof requireAuthenticatedUser>[0], reply: Parameters<typeof requireAuthenticatedUser>[1], database: Pool) => {
  const account = await requireAuthenticatedUser(request, reply, database);
  if (!account) return null;
  if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
    reply.code(403).send({ code: "FILA_FORBIDDEN", message: "Apenas supervisores e assistentes podem gerenciar a Fila." });
    return null;
  }
  return account;
};

const controlSelect = `
  SELECT c.empresa_id, c.codigo, c.empresa, c.cnpj, c.data_contrato,
         c.waiting_days_snapshot, c.eligible_at, c.state, c.manual_block_until,
         c.manual_reason, c.manual_override_by, p.display_name AS manual_override_name,
         c.manual_override_at, c.created_at, c.updated_at,
         CASE
           WHEN c.state = 'BLOCKED_MANUAL' AND (c.manual_block_until IS NULL OR c.manual_block_until > now()) THEN 'BLOCKED_MANUAL'
           WHEN c.state = 'RELEASED_MANUAL' THEN 'RELEASED_MANUAL'
           WHEN c.eligible_at < $1::timestamptz THEN 'READY_AUTO'
           WHEN c.eligible_at <= now() THEN 'RELEASE_PENDING'
           ELSE 'PENDING_WAIT'
         END AS effective_state,
         GREATEST(0, ((c.eligible_at AT TIME ZONE 'America/Fortaleza')::date - (now() AT TIME ZONE 'America/Fortaleza')::date))::integer AS days_remaining
  FROM public.queue_release_controls c
  LEFT JOIN public.profiles p ON p.user_id = c.manual_override_by
  WHERE c.removed_at IS NULL`;

const ensureSettings = async (client: Pool | PoolClient) => {
  const result = await client.query<Record<string, unknown>>(
    "SELECT id, feature_start_at, default_waiting_days, reminder_days, created_at, updated_at FROM public.queue_release_settings WHERE id = true",
  );
  if (result.rowCount !== 1) throw new Error("Fila settings row is missing; database migration/import is incomplete");
  return result.rows[0];
};

const syncStates = async (client: PoolClient) => {
  await client.query(
    `UPDATE public.queue_release_controls
     SET state = CASE WHEN eligible_at < $1::timestamptz THEN 'READY_AUTO'
                      WHEN eligible_at <= now() THEN 'RELEASE_PENDING'
                      ELSE 'PENDING_WAIT' END,
         manual_block_until = NULL, manual_reason = NULL, updated_at = now()
     WHERE (state IN ('PENDING_WAIT', 'RELEASE_PENDING', 'READY_AUTO')
            AND state <> CASE WHEN eligible_at < $1::timestamptz THEN 'READY_AUTO'
                              WHEN eligible_at <= now() THEN 'RELEASE_PENDING'
                              ELSE 'PENDING_WAIT' END)
        OR (state = 'BLOCKED_MANUAL' AND manual_block_until IS NOT NULL AND manual_block_until <= now())`,
    [cutoff],
  );
};

export const registerFilaRoutes = (app: FastifyInstance, database: Pool, odontoartToken: string) => {
  app.get("/api/fila/settings", async (request, reply) => {
    const account = await requireFilaManager(request, reply, database);
    if (!account) return;
    const settings = await ensureSettings(database);
    return reply.send({ data: settings });
  });

  app.put("/api/fila/settings", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireFilaManager(request, reply, database);
    if (!account) return;
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_FILA_SETTINGS", message: "As configurações da Fila são inválidas.", details: parsed.error.issues });
    const result = await database.query<Record<string, unknown>>(
      `UPDATE public.queue_release_settings
       SET default_waiting_days = $1, reminder_days = $2::integer[], updated_at = now()
       WHERE id = true
       RETURNING id, feature_start_at, default_waiting_days, reminder_days, created_at, updated_at`,
      [parsed.data.default_waiting_days, parsed.data.reminder_days],
    );
    if (result.rowCount !== 1) throw new Error("Fila settings row is missing during update; database import is incomplete");
    return reply.send({ data: result.rows[0] });
  });

  app.get("/api/fila/controls", async (request, reply) => {
    const account = await requireFilaManager(request, reply, database);
    if (!account) return;
    const parsedQuery = controlQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) return reply.code(400).send({ code: "INVALID_FILA_FILTER", message: "Filtro da Fila inválido.", details: parsedQuery.error.issues });
    const query = parsedQuery.data;
    const search = query.search ?? "";
    const conditions: string[] = [];
    const values: unknown[] = [cutoff];
    if (query.state) {
      values.push(query.state);
      conditions.push(`q.effective_state = $${values.length}`);
    }
    if (search) {
      values.push(query.searchMode === "empresa" ? `%${search}%` : search);
      conditions.push(query.searchMode === "empresa" ? `q.empresa ILIKE $${values.length}` : `q.codigo = $${values.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await database.query(
      `WITH q AS (${controlSelect}) SELECT * FROM q ${where} ORDER BY created_at DESC, empresa_id`,
      values,
    );
    return reply.send({ data: result.rows });
  });

  app.post("/api/fila/actions", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireFilaManager(request, reply, database);
    if (!account) return;
    const parsed = actionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_FILA_ACTION", message: "A ação da Fila é inválida.", details: parsed.error.issues });
    if (parsed.data.action === "SET_WAITING_DAYS" && !parsed.data.waiting_days) {
      return reply.code(400).send({ code: "FILA_WAITING_DAYS_REQUIRED", message: "Informe um prazo válido para atualização." });
    }
    if (parsed.data.action === "BLOCK_DAYS" && !parsed.data.block_days) {
      return reply.code(400).send({ code: "FILA_BLOCK_DAYS_REQUIRED", message: "Informe a quantidade de dias para bloqueio." });
    }
    const row = await withTransaction(database, async (client) => {
      const currentResult = await client.query<Record<string, unknown>>(
        "SELECT * FROM public.queue_release_controls WHERE empresa_id = $1::uuid AND removed_at IS NULL FOR UPDATE",
        [parsed.data.empresa_id],
      );
      const current = currentResult.rows[0];
      if (!current) return null;
      let updated;
      const { action, reason, waiting_days: waitingDays, block_days: blockDays, empresa_id: empresaId } = parsed.data;
      if (action === "RELEASE_NOW") {
        updated = await client.query(
          `UPDATE public.queue_release_controls SET state = 'RELEASED_MANUAL', manual_block_until = NULL,
             manual_reason = $2, manual_override_by = $3::uuid, manual_override_at = now(), updated_at = now()
           WHERE empresa_id = $1::uuid RETURNING *`, [empresaId, reason ?? null, account.id],
        );
      } else if (action === "SET_WAITING_DAYS") {
        if (!waitingDays) throw new Error("Validated Fila waiting_days is unexpectedly missing");
        updated = await client.query(
          `UPDATE public.queue_release_controls
           SET waiting_days_snapshot = $2,
               eligible_at = ((data_contrato::timestamp + interval '12 hour') + make_interval(days => $2)) AT TIME ZONE 'UTC',
               state = CASE WHEN (((data_contrato::timestamp + interval '12 hour') + make_interval(days => $2)) AT TIME ZONE 'UTC') < $3::timestamptz THEN 'READY_AUTO'
                            WHEN (((data_contrato::timestamp + interval '12 hour') + make_interval(days => $2)) AT TIME ZONE 'UTC') <= now() THEN 'RELEASE_PENDING'
                            ELSE 'PENDING_WAIT' END,
               manual_block_until = NULL, manual_reason = $4, manual_override_by = $5::uuid,
               manual_override_at = now(), updated_at = now()
           WHERE empresa_id = $1::uuid RETURNING *`, [empresaId, waitingDays, cutoff, reason ?? null, account.id],
        );
      } else if (action === "BLOCK_DAYS") {
        if (!blockDays) throw new Error("Validated Fila block_days is unexpectedly missing");
        updated = await client.query(
          `UPDATE public.queue_release_controls SET state = 'BLOCKED_MANUAL', manual_block_until = now() + make_interval(days => $2),
             manual_reason = $3, manual_override_by = $4::uuid, manual_override_at = now(), updated_at = now()
           WHERE empresa_id = $1::uuid RETURNING *`, [empresaId, blockDays, reason ?? null, account.id],
        );
      } else {
        updated = await client.query(
          `UPDATE public.queue_release_controls
           SET state = CASE WHEN eligible_at < $2::timestamptz THEN 'READY_AUTO' WHEN eligible_at <= now() THEN 'RELEASE_PENDING' ELSE 'PENDING_WAIT' END,
               manual_block_until = NULL, manual_reason = $3, manual_override_by = $4::uuid,
               manual_override_at = now(), updated_at = now()
           WHERE empresa_id = $1::uuid RETURNING *`, [empresaId, cutoff, reason ?? null, account.id],
        );
      }
      const next = updated.rows[0];
      const actorName = account.nome ?? account.display_name ?? "";
      const eventType = action === "RELEASE_NOW" ? "RELEASED_MANUAL" : action === "BLOCK_DAYS" ? "BLOCKED_MANUAL" : "RULE_CHANGED";
      const payload = action === "SET_WAITING_DAYS"
        ? { old_waiting_days: current.waiting_days_snapshot, new_waiting_days: next.waiting_days_snapshot, old_eligible_at: current.eligible_at, new_eligible_at: next.eligible_at, reason: reason ?? "", actor_name: actorName }
        : { old_state: current.state, new_state: next.state, block_until: next.manual_block_until, reason: reason ?? "", actor_name: actorName };
      await client.query(
        "INSERT INTO public.queue_release_events (empresa_id, event_type, payload, created_by) VALUES ($1::uuid, $2, $3::jsonb, $4::uuid)",
        [empresaId, eventType, JSON.stringify(payload), account.id],
      );
      const result = await client.query(`WITH q AS (${controlSelect}) SELECT * FROM q WHERE empresa_id = $2::uuid`, [cutoff, empresaId]);
      return result.rows[0];
    });
    if (!row) return reply.code(404).send({ code: "FILA_COMPANY_NOT_FOUND", message: "Empresa não registrada na Fila." });
    return reply.send({ data: row });
  });

  app.post("/api/fila/countdowns", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireFilaManager(request, reply, database);
    if (!account) return;
    const inserted = await withTransaction(database, async (client) => {
      await syncStates(client);
      const settings = await ensureSettings(client);
      const result = await client.query(
        `WITH candidates AS (
           SELECT c.empresa_id, c.codigo, c.empresa, c.eligible_at,
                  ((c.eligible_at AT TIME ZONE 'America/Fortaleza')::date - (now() AT TIME ZONE 'America/Fortaleza')::date)::integer AS days_left
           FROM public.queue_release_controls c WHERE c.state = 'PENDING_WAIT'
         ), due AS (
           SELECT candidates.*, CASE days_left WHEN 30 THEN 'COUNTDOWN_30' WHEN 15 THEN 'COUNTDOWN_15' WHEN 7 THEN 'COUNTDOWN_7' WHEN 1 THEN 'COUNTDOWN_1' END AS event_type
           FROM candidates WHERE days_left = ANY($1::integer[])
         )
         INSERT INTO public.queue_release_events (empresa_id, event_type, payload, created_by)
         SELECT empresa_id, event_type, jsonb_build_object('codigo', codigo, 'empresa', empresa, 'days_left', days_left, 'eligible_at', eligible_at), NULL
         FROM due WHERE event_type IS NOT NULL ON CONFLICT DO NOTHING RETURNING id`,
        [settings.reminder_days],
      );
      return result.rowCount ?? 0;
    });
    return reply.send({ inserted });
  });

  app.post("/api/fila/reconcile", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireFilaManager(request, reply, database);
    if (!account) return;
    const parsed = reconcileSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_FILA_RECONCILIATION", message: "Informe um código de empresa válido." });
    const empresaResult = await database.query<{ id: string }>(
      `SELECT id FROM public.empresas WHERE codigo = $1 AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [parsed.data.codigo],
    );
    const empresaId = empresaResult.rows[0]?.id;
    if (!empresaId) return reply.send({ found: false, changed: false });

    let erpPayload: unknown;
    try {
      erpPayload = await fetchOdontoartCompany(odontoartToken, parsed.data.codigo);
    } catch (error) {
      request.log.error({ err: error, empresaId, codigo: parsed.data.codigo }, "Fila ERP reconciliation failed");
      if (!(error instanceof OdontoartErpError)) throw error;
      return reply.code(error.status).send({
        code: error.code,
        message: error.message,
        details: error.upstreamStatus ? { upstream_status: error.upstreamStatus } : undefined,
      });
    }
    const dataContrato = resolveFilaDataContrato(erpPayload);
    const reconciliation = await withTransaction(database, async (client) => {
      const controlResult = await client.query<Record<string, unknown>>(
        "SELECT * FROM public.queue_release_controls WHERE empresa_id = $1::uuid FOR UPDATE",
        [empresaId],
      );
      const current = controlResult.rows[0];
      const eligible = dataContrato !== null && dataContrato >= "2026-01-01";
      if (!eligible) {
        if (!current || current.removed_at) return { found: true, changed: false, reason: dataContrato ? "DATA_CONTRATO_FORA_DO_CORTE" : "DATA_CONTRATO_INVALIDA_OU_AUSENTE" };
        await client.query(
          `UPDATE public.queue_release_controls
           SET removed_at = now(), removal_reason = $2, updated_at = now()
           WHERE empresa_id = $1::uuid`,
          [empresaId, dataContrato ? "DATA_CONTRATO_FORA_DO_CORTE" : "DATA_CONTRATO_INVALIDA_OU_AUSENTE"],
        );
        await client.query(
          `INSERT INTO public.queue_release_events (empresa_id, event_type, payload, created_by)
           VALUES ($1::uuid, 'RULE_CHANGED', $2::jsonb, $3::uuid)`,
          [empresaId, JSON.stringify({ change: "REMOVED_FROM_QUEUE", previous_data_contrato: current.data_contrato, reason: dataContrato ? "DATA_CONTRATO_FORA_DO_CORTE" : "DATA_CONTRATO_INVALIDA_OU_AUSENTE", actor_name: account.nome ?? account.display_name ?? "" }), account.id],
        );
        return { found: true, changed: true, reason: dataContrato ? "DATA_CONTRATO_FORA_DO_CORTE" : "DATA_CONTRATO_INVALIDA_OU_AUSENTE" };
      }

      const settings = await ensureSettings(client) as { default_waiting_days: number };
      const waitingDays = Number(settings.default_waiting_days);
      if (!Number.isInteger(waitingDays) || waitingDays <= 0) throw new Error(`Invalid queue_release_settings.default_waiting_days: ${settings.default_waiting_days}`);
      const eligibleAt = "((($2::date::timestamp + interval '12 hours') + make_interval(days => $3)) AT TIME ZONE 'UTC')";
      if (!current) {
        const inserted = await client.query(
          `INSERT INTO public.queue_release_controls
             (empresa_id, codigo, empresa, cnpj, data_contrato, waiting_days_snapshot, eligible_at, state, manual_override_by, manual_override_at)
           SELECT $1::uuid, e.codigo, e.empresa, e.cnpj, $2::date, $3::integer, ${eligibleAt},
                  CASE WHEN ${eligibleAt} < $4::timestamptz THEN 'READY_AUTO'
                       WHEN ${eligibleAt} <= now() THEN 'RELEASE_PENDING' ELSE 'PENDING_WAIT' END,
                  $5::uuid, now()
           FROM public.empresas e WHERE e.id = $1::uuid RETURNING *`,
          [empresaId, dataContrato, waitingDays, cutoff, account.id],
        );
        const created = inserted.rows[0];
        if (!created) throw new Error(`Company ${empresaId} disappeared during Fila reconciliation`);
        await client.query(
          `INSERT INTO public.queue_release_events (empresa_id, event_type, payload, created_by)
           VALUES ($1::uuid, 'NEW_COMPANY_WAITING', $2::jsonb, $3::uuid)`,
          [empresaId, JSON.stringify({ codigo: created.codigo, empresa: created.empresa, data_contrato: created.data_contrato, eligible_at: created.eligible_at, waiting_days: waitingDays, actor_name: account.nome ?? account.display_name ?? "" }), account.id],
        );
        return { found: true, changed: true, reason: "REGISTERED" };
      }

      if (String(current.data_contrato).slice(0, 10) === dataContrato && !current.removed_at) {
        return { found: true, changed: false, reason: "DATA_CONTRATO_ELEGIVEL" };
      }
      const updated = await client.query(
        `UPDATE public.queue_release_controls
         SET data_contrato = $2::date, waiting_days_snapshot = $3,
             eligible_at = ${eligibleAt},
             state = CASE WHEN ${eligibleAt} < $4::timestamptz THEN 'READY_AUTO'
                          WHEN ${eligibleAt} <= now() THEN 'RELEASE_PENDING' ELSE 'PENDING_WAIT' END,
             removed_at = NULL, removal_reason = NULL, manual_block_until = NULL,
             manual_reason = NULL, manual_override_by = $5::uuid, manual_override_at = now(), updated_at = now()
         WHERE empresa_id = $1::uuid RETURNING *`,
        [empresaId, dataContrato, waitingDays, cutoff, account.id],
      );
      const next = updated.rows[0];
      await client.query(
        `INSERT INTO public.queue_release_events (empresa_id, event_type, payload, created_by)
         VALUES ($1::uuid, 'RULE_CHANGED', $2::jsonb, $3::uuid)`,
        [empresaId, JSON.stringify({ old_data_contrato: current.data_contrato, new_data_contrato: next.data_contrato, old_eligible_at: current.eligible_at, new_eligible_at: next.eligible_at, old_waiting_days: current.waiting_days_snapshot, new_waiting_days: next.waiting_days_snapshot, actor_name: account.nome ?? account.display_name ?? "" }), account.id],
      );
      return { found: true, changed: true, reason: "DATA_CONTRATO_ELEGIVEL" };
    });
    return reply.send(reconciliation);
  });

  app.get("/api/fila/notifications", async (request, reply) => {
    const account = await requireFilaManager(request, reply, database);
    if (!account) return;
    const parsed = notificationQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_FILA_NOTIFICATION_QUERY", message: "Parâmetros de aviso inválidos." });
    const result = await database.query(
      `SELECT e.id AS event_id, c.empresa_id, c.codigo, c.empresa, e.event_type, e.payload, e.created_by, e.created_at
       FROM public.queue_release_events e
       JOIN public.queue_release_controls c ON c.empresa_id = e.empresa_id
       WHERE c.removed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM public.queue_release_event_receipts r WHERE r.event_id = e.id AND r.user_id = $1::uuid)
       ORDER BY e.created_at ASC LIMIT $2`,
      [account.id, parsed.data.limit],
    );
    return reply.send({ data: result.rows });
  });

  app.post("/api/fila/notifications/:id/acknowledge", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireFilaManager(request, reply, database);
    if (!account) return;
    const parsed = idParamsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_FILA_EVENT_ID", message: "Identificador do aviso inválido." });
    const result = await database.query(
      `INSERT INTO public.queue_release_event_receipts (event_id, user_id)
       SELECT e.id, $2::uuid FROM public.queue_release_events e WHERE e.id = $1::uuid
       ON CONFLICT (event_id, user_id) DO NOTHING RETURNING event_id`,
      [parsed.data.id, account.id],
    );
    if (!result.rowCount) {
      const exists = await database.query("SELECT 1 FROM public.queue_release_events WHERE id = $1::uuid", [parsed.data.id]);
      if (!exists.rowCount) return reply.code(404).send({ code: "FILA_EVENT_NOT_FOUND", message: "Aviso não encontrado." });
    }
    return reply.send({ acknowledged: true });
  });

  app.get("/api/fila/routing-blocks", async (request, reply) => {
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    const result = await database.query<{ empresa_id: string }>(
      `WITH q AS (${controlSelect})
       SELECT empresa_id FROM q
       WHERE effective_state NOT IN ('RELEASED_MANUAL')
         AND NOT (effective_state = 'READY_AUTO' AND eligible_at < $1::timestamptz)`,
      [cutoff],
    );
    return reply.send({ data: result.rows });
  });
};
