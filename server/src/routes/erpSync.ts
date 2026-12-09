import bcrypt from "bcryptjs";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { buildErpUpdates, erpSyncFields, extractErpCompany, normalizeErpSyncValue, parseErpSyncCodes, type ErpSyncField, type ErpSyncUpdates } from "../erpSyncDomain.js";
import { fetchOdontoartCompany, OdontoartErpError } from "../odontoartErpClient.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin, type AuthenticatedAccount } from "./auth.js";

const unlockSchema = z.object({ release_password: z.string().trim().min(1).max(1024) }).strict();
const lockSchema = z.object({ unlock_token: z.uuid() }).strict();
const codesSchema = z.array(z.string().max(500)).min(1).max(1000);
const previewSchema = z.object({ unlock_token: z.uuid(), codes: codesSchema }).strict();
const executeSchema = z.object({
  unlock_token: z.uuid(),
  codes: codesSchema,
  offset: z.number().int().min(0),
  limit: z.number().int().min(1).max(50),
  field: z.enum(erpSyncFields).optional(),
}).strict();
const unlockTtlMinutes = 30;
const maxWaveLimit = 50;
const defaultWaveLimit = 20;
const concurrency = 2;

class ErpSyncUnlockError extends Error {
  constructor() {
    super("Sessão de liberação inválida ou expirada. Desbloqueie novamente.");
    this.name = "ErpSyncUnlockError";
  }
}

type SyncStatus = "updated" | "no_changes" | "local_not_found" | "erp_not_found" | "no_mapped_fields" | "failed";
type SyncResult = {
  code: string;
  status: SyncStatus;
  updated_rows: number;
  changed_rows: number;
  fields: string[];
  field_details: Array<{ field: string; from_values: Array<string | number | null>; to_value: string | number | null; changed: boolean; changed_rows: number }>;
  changes: Array<{ field: string; from_values: Array<string | number | null>; to_value: string | number | null; changed_rows: number }>;
  message: string | null;
};

const requireSyncAdmin = async (request: FastifyRequest, reply: FastifyReply, database: Pool) => {
  const account = await requireAuthenticatedUser(request, reply, database);
  if (!account) return null;
  if (account.role !== "ADMIN") {
    await writeErpSyncLog(database, account.id, "access", "denied", { reason: "role_not_allowed", role: account.role });
    reply.code(403).send({ code: "ERP_SYNC_FORBIDDEN", message: "O módulo Sync é exclusivo do administrador." });
    return null;
  }
  return account;
};

const writeErpSyncLog = async (
  target: Pool | PoolClient,
  userId: string,
  action: string,
  status: "success" | "denied" | "error",
  details: Record<string, unknown>,
) => {
  await target.query(
    `INSERT INTO public.erp_sync_manual_logs (user_id, action, status, details)
     VALUES ($1::uuid, $2, $3, $4::jsonb)`,
    [userId, action, status, JSON.stringify(details)],
  );
};

const sendFailure = (reply: FastifyReply, error: unknown, action: string) => {
  if (error instanceof ErpSyncUnlockError) {
    return reply.code(403).send({ code: "ERP_SYNC_UNLOCK_EXPIRED", message: error.message });
  }
  if (error instanceof OdontoartErpError) {
    return reply.code(error.status).send({ code: error.code, message: error.message, details: error.upstreamStatus ? { upstream_status: error.upstreamStatus } : undefined });
  }
  const message = error instanceof Error ? error.message : String(error);
  return reply.code(500).send({ code: "ERP_SYNC_FAILED", message: `Falha em ${action}: ${message}` });
};

const validateUnlock = async (client: PoolClient, token: string, userId: string) => {
  const result = await client.query(
    `UPDATE public.erp_sync_unlock_sessions
     SET last_used_at = now()
     WHERE id = $1::uuid AND user_id = $2::uuid AND revoked_at IS NULL AND expires_at > now()
     RETURNING id`,
    [token, userId],
  );
  if (result.rowCount !== 1) throw new ErpSyncUnlockError();
};

const codesFromRequest = (values: string[]) => {
  const codes = parseErpSyncCodes(values);
  if (!codes.length) throw new Error("Informe ao menos um código.");
  return codes;
};

const previewCodes = async (client: PoolClient, codes: string[]) => {
  const result = await client.query<{ codigo: string | null; empresa: string | null }>(
    `SELECT codigo, empresa FROM public.empresas
     WHERE deleted_at IS NULL AND codigo = ANY($1::text[])
     ORDER BY created_at, id`,
    [codes],
  );
  const stats = new Map<string, { local_rows_count: number; sample_company: string | null }>();
  for (const row of result.rows) {
    const code = row.codigo?.trim();
    if (!code) continue;
    const current = stats.get(code);
    if (current) current.local_rows_count += 1;
    else stats.set(code, { local_rows_count: 1, sample_company: row.empresa });
  }
  const found = codes.filter((code) => stats.has(code));
  const missing = codes.filter((code) => !stats.has(code));
  return {
    normalized_codes: codes,
    total_codes: codes.length,
    found_local_count: found.length,
    missing_local_count: missing.length,
    found_local_codes: found,
    missing_local_codes: missing,
    recommended_wave_limit: defaultWaveLimit,
    max_wave_limit: maxWaveLimit,
    items: codes.map((code) => {
      const local = stats.get(code);
      return { code, local_rows_count: local?.local_rows_count ?? 0, sample_company: local?.sample_company ?? null, found_local: Boolean(local) };
    }),
  };
};

const fetchWavePayloads = async (codes: string[], token: string) => {
  const payloads = new Array<{ code: string; payload: unknown | null; error: string | null }>(codes.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= codes.length) return;
      const code = codes[index];
      try {
        payloads[index] = { code, payload: await fetchOdontoartCompany(token, code), error: null };
      } catch (error) {
        payloads[index] = { code, payload: null, error: error instanceof Error ? error.message : String(error) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, codes.length) }, () => worker()));
  return payloads;
};

const getLocalRows = async (client: PoolClient, code: string) => {
  const result = await client.query<Record<string, unknown>>(
    `SELECT id, codigo, obs, created_at, cnpj, empresa, grupo, obs_comercial, corte, venc, valor,
            vidas_qtde, situacao, cidade, uf, endereco, complemento, bairro, cep
     FROM public.empresas
     WHERE deleted_at IS NULL AND codigo = $1
     ORDER BY created_at, id
     FOR UPDATE`,
    [code],
  );
  return result.rows;
};

const makeResult = (code: string, status: SyncStatus, message: string | null = null): SyncResult => ({
  code, status, updated_rows: 0, changed_rows: 0, fields: [], field_details: [], changes: [], message,
});

const executePreparedWave = async (
  client: PoolClient,
  account: AuthenticatedAccount,
  prepared: Array<{ code: string; payload: unknown | null; error: string | null }>,
  selectedField?: ErpSyncField,
) => {
  const results: SyncResult[] = [];
  for (const item of prepared) {
    if (item.error) {
      results.push(makeResult(item.code, "failed", item.error));
      continue;
    }
    const erpCompany = extractErpCompany(item.payload);
    if (!erpCompany) {
      results.push(makeResult(item.code, "erp_not_found", "Empresa não encontrada no ERP."));
      continue;
    }
    const mapped = buildErpUpdates(erpCompany, item.payload);
    const updates: ErpSyncUpdates = selectedField
      ? selectedField in mapped ? { [selectedField]: mapped[selectedField] } : {}
      : mapped;
    const fields = Object.keys(updates) as ErpSyncField[];
    if (!fields.length) {
      results.push(makeResult(item.code, "no_mapped_fields", "Nenhum campo mapeado retornado pelo ERP para este código."));
      continue;
    }
    const localRows = await getLocalRows(client, item.code);
    if (!localRows.length) {
      results.push(makeResult(item.code, "local_not_found", "Código não encontrado na base local."));
      continue;
    }
    const matrixRows = localRows.filter((row) => row.obs === null || (typeof row.obs === "string" && row.obs.trim() === ""));
    const comparisonRows = matrixRows.length ? matrixRows : localRows.slice(0, 1);

    const changedComparisonRowIds = new Set<string>();
    const fieldDetails = fields.map((field) => {
      const toValue = normalizeErpSyncValue(field, updates[field]);
      const fromValues: Array<string | number | null> = [];
      const seen = new Set<string>();
      let changedRowsCount = 0;
      for (const row of comparisonRows) {
        const current = normalizeErpSyncValue(field, row[field]);
        if (current === toValue) continue;
        changedRowsCount += 1;
        changedComparisonRowIds.add(String(row.id));
        const key = `${typeof current}:${String(current)}`;
        if (!seen.has(key)) {
          seen.add(key);
          fromValues.push(current);
        }
      }
      return { field, from_values: fromValues, to_value: toValue, changed: changedRowsCount > 0, changed_rows: changedRowsCount };
    });
    const changes = fieldDetails.filter((field) => field.changed).map(({ changed: _changed, ...change }) => change);
    if (!changedComparisonRowIds.size) {
      results.push({ ...makeResult(item.code, "no_changes", "Sem alterações detectadas nos registros canônicos."), fields, field_details: fieldDetails });
      continue;
    }

    const changedRows = new Map<string, { old: Record<string, unknown>; updates: Partial<Record<ErpSyncField, string | number>> }>();
    for (const row of localRows) {
      const id = String(row.id);
      const entry = { old: row, updates: {} as Partial<Record<ErpSyncField, string | number>> };
      for (const field of fields) {
        if (normalizeErpSyncValue(field, row[field]) !== normalizeErpSyncValue(field, updates[field])) {
          entry.updates[field] = updates[field];
        }
      }
      if (Object.keys(entry.updates).length) changedRows.set(id, entry);
    }

    let updatedCount = 0;
    for (const [id, change] of changedRows) {
      const changedFields = Object.keys(change.updates) as ErpSyncField[];
      const assignments = changedFields.map((field, index) => `\"${field}\" = $${index + 1}`).join(", ");
      const values = changedFields.map((field) => change.updates[field]);
      const update = await client.query<{ data: Record<string, unknown> }>(
        `UPDATE public.empresas SET ${assignments}, updated_at = now()
         WHERE id = $${values.length + 1}::uuid AND deleted_at IS NULL
         RETURNING to_jsonb(empresas) AS data`,
        [...values, id],
      );
      const next = update.rows[0]?.data;
      if (!next) throw new Error(`Empresa ${id} desapareceu durante sincronização do ERP.`);
      await writeAudit(client, account, "empresas", "UPDATE", id, change.old, next);
      updatedCount += 1;
    }
    results.push({
      code: item.code,
      status: "updated",
      updated_rows: updatedCount,
      changed_rows: changedComparisonRowIds.size,
      fields,
      field_details: fieldDetails,
      changes,
      message: null,
    });
  }
  return results;
};

const summarize = (results: SyncResult[]) => ({
  updated: results.filter((item) => item.status === "updated").length,
  no_changes: results.filter((item) => item.status === "no_changes").length,
  local_not_found: results.filter((item) => item.status === "local_not_found").length,
  erp_not_found: results.filter((item) => item.status === "erp_not_found").length,
  no_mapped_fields: results.filter((item) => item.status === "no_mapped_fields").length,
  failed: results.filter((item) => item.status === "failed").length,
});

export const registerErpSyncRoutes = (app: FastifyInstance, database: Pool, odontoartToken: string) => {
  app.post("/api/erp-sync/unlock", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireSyncAdmin(request, reply, database);
    if (!account) return;
    const parsed = unlockSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_ERP_SYNC_UNLOCK", message: "Informe a senha de liberação." });
    const result = await withTransaction(database, async (client) => {
      const secret = await client.query<{ password_hash: string }>(
        `SELECT password_hash FROM public.erp_sync_release_secret WHERE id = true AND is_active = true FOR SHARE`,
      );
      if (secret.rowCount !== 1) {
        await writeErpSyncLog(client, account.id, "unlock", "error", { reason: "active_release_secret_missing" });
        return { kind: "missing-secret" as const };
      }
      const valid = await bcrypt.compare(parsed.data.release_password, secret.rows[0].password_hash);
      if (!valid) {
        await writeErpSyncLog(client, account.id, "unlock", "denied", { reason: "invalid_password" });
        return { kind: "invalid-password" as const };
      }
      await client.query(
        "DELETE FROM public.erp_sync_unlock_sessions WHERE expires_at <= now() OR revoked_at IS NOT NULL",
      );
      const session = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO public.erp_sync_unlock_sessions (user_id, expires_at)
         VALUES ($1::uuid, now() + interval '30 minutes') RETURNING id, expires_at`,
        [account.id],
      );
      const data = session.rows[0];
      if (!data) throw new Error("ERP unlock session insert returned no row");
      await writeErpSyncLog(client, account.id, "unlock", "success", { expires_at: data.expires_at });
      return { kind: "unlocked" as const, data };
    });
    if (result.kind === "missing-secret") return reply.code(503).send({ code: "ERP_SYNC_RELEASE_SECRET_MISSING", message: "A senha de liberação da sincronização ERP não está configurada no banco nativo." });
    if (result.kind === "invalid-password") return reply.code(403).send({ code: "ERP_SYNC_INVALID_RELEASE_PASSWORD", message: "Senha de liberação inválida." });
    return reply.send({ unlock_token: result.data.id, expires_at: result.data.expires_at, ttl_minutes: unlockTtlMinutes });
  });

  app.post("/api/erp-sync/lock", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireSyncAdmin(request, reply, database);
    if (!account) return;
    const parsed = lockSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_ERP_SYNC_LOCK", message: "O token da sessão de liberação é inválido." });
    const revoked = await withTransaction(database, async (client) => {
      const result = await client.query(
        `UPDATE public.erp_sync_unlock_sessions
         SET revoked_at = now(), last_used_at = now()
         WHERE id = $1::uuid AND user_id = $2::uuid AND revoked_at IS NULL AND expires_at > now()
         RETURNING id`,
        [parsed.data.unlock_token, account.id],
      );
      if (result.rowCount !== 1) return false;
      await writeErpSyncLog(client, account.id, "lock", "success", { session_id: parsed.data.unlock_token });
      return true;
    });
    if (!revoked) return reply.code(404).send({ code: "ERP_SYNC_UNLOCK_SESSION_NOT_FOUND", message: "A sessão de liberação não está ativa." });
    return reply.send({ revoked: true });
  });

  app.post("/api/erp-sync/preview", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireSyncAdmin(request, reply, database);
    if (!account) return;
    const parsed = previewSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_ERP_SYNC_PREVIEW", message: "Os códigos e o token de liberação são inválidos.", details: parsed.error.issues });
    try {
      const codes = codesFromRequest(parsed.data.codes);
      const result = await withTransaction(database, async (client) => {
        await validateUnlock(client, parsed.data.unlock_token, account.id);
        const preview = await previewCodes(client, codes);
        await writeErpSyncLog(client, account.id, "preview", "success", {
          total_codes: preview.total_codes,
          found_local: preview.found_local_count,
          missing_local: preview.missing_local_count,
        });
        return preview;
      });
      return reply.send(result);
    } catch (error) {
      request.log.error({ err: error, userId: account.id }, "ERP sync preview failed");
      try {
        await writeErpSyncLog(database, account.id, "preview", "error", { error: error instanceof Error ? error.message : String(error) });
      } catch (logError) {
        request.log.error({ err: logError, originalError: error, userId: account.id }, "ERP sync preview failure log could not be written");
        return reply.code(500).send({ code: "ERP_SYNC_FAILED_AND_LOG_FAILED", message: "A prévia falhou e também não foi possível registrar o erro no histórico.", details: { operation_error: error instanceof Error ? error.message : String(error), log_error: logError instanceof Error ? logError.message : String(logError) } });
      }
      return sendFailure(reply, error, "preview ERP");
    }
  });

  app.post("/api/erp-sync/execute-wave", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireSyncAdmin(request, reply, database);
    if (!account) return;
    const parsed = executeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "INVALID_ERP_SYNC_WAVE", message: "Os parâmetros da onda ERP são inválidos.", details: parsed.error.issues });
    try {
      const codes = codesFromRequest(parsed.data.codes);
      await withTransaction(database, (client) => validateUnlock(client, parsed.data.unlock_token, account.id));
      const waveCodes = codes.slice(parsed.data.offset, parsed.data.offset + parsed.data.limit);
      if (!waveCodes.length) {
        return reply.send({
          processed_count: 0,
          next_offset: parsed.data.offset,
          has_more: false,
          remaining_count: 0,
          max_wave_limit: maxWaveLimit,
          results: [],
          summary: summarize([]),
        });
      }
      const payloads = await fetchWavePayloads(waveCodes, odontoartToken);
      const result = await withTransaction(database, async (client) => {
        await validateUnlock(client, parsed.data.unlock_token, account.id);
        const results = await executePreparedWave(client, account, payloads, parsed.data.field);
        const nextOffset = parsed.data.offset + waveCodes.length;
        const remainingCount = Math.max(0, codes.length - nextOffset);
        const summary = summarize(results);
        await writeErpSyncLog(client, account.id, "execute-wave", "success", {
          offset: parsed.data.offset,
          limit: parsed.data.limit,
          processed_count: waveCodes.length,
          remaining_count: remainingCount,
          summary,
        });
        return {
          processed_count: waveCodes.length,
          next_offset: nextOffset,
          has_more: remainingCount > 0,
          remaining_count: remainingCount,
          max_wave_limit: maxWaveLimit,
          results,
          summary,
        };
      });
      return reply.send(result);
    } catch (error) {
      request.log.error({ err: error, userId: account.id }, "ERP sync wave failed");
      try {
        await writeErpSyncLog(database, account.id, "execute-wave", "error", { error: error instanceof Error ? error.message : String(error), offset: parsed.data.offset });
      } catch (logError) {
        request.log.error({ err: logError, originalError: error, userId: account.id }, "ERP sync failure log could not be written");
        return reply.code(500).send({ code: "ERP_SYNC_FAILED_AND_LOG_FAILED", message: "A onda falhou e também não foi possível registrar o erro no histórico.", details: { operation_error: error instanceof Error ? error.message : String(error), log_error: logError instanceof Error ? logError.message : String(logError) } });
      }
      return sendFailure(reply, error, "onda ERP");
    }
  });
};
