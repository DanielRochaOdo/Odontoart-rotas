import type { PoolClient } from "pg";
import type { AuthenticatedAccount } from "./routes/auth.js";
import { writeAudit } from "./audit.js";
import type { EmpresaCreateInput } from "./schemas/empresaCreate.js";
import { normalizeVisitProfile } from "./perfilVisita.js";
import { resolveFilaDataContrato } from "./filaDataContrato.js";

export type QueueCandidate =
  | { registered: false; reason: "NO_CODE" | "ERP_COMPANY_NOT_FOUND" | "NO_CONTRACT_DATE" | "BEFORE_CUTOFF" }
  | { registered: true; dataContrato: string };

export type QueueRegistration =
  | { registered: true; reason: "REGISTERED" }
  | { registered: false; reason: "NO_CODE" | "ERP_COMPANY_NOT_FOUND" | "NO_CONTRACT_DATE" | "BEFORE_CUTOFF" | "OUTSIDE_FEATURE_SCOPE" };

export const queueCandidateFor = (code: string | null, payload: unknown): QueueCandidate => {
  if (!code) return { registered: false, reason: "NO_CODE" };
  if (!payload || typeof payload !== "object") return { registered: false, reason: "ERP_COMPANY_NOT_FOUND" };
  const record = payload as Record<string, unknown>;
  const rows = Array.isArray(record.dados) ? record.dados : Array.isArray(payload) ? payload : [];
  if (!rows.length || rows[0] === null || typeof rows[0] !== "object") {
    return { registered: false, reason: "ERP_COMPANY_NOT_FOUND" };
  }
  const dataContrato = resolveFilaDataContrato(payload);
  if (!dataContrato) return { registered: false, reason: "NO_CONTRACT_DATE" };
  if (dataContrato < "2026-01-01") return { registered: false, reason: "BEFORE_CUTOFF" };
  return { registered: true, dataContrato };
};

export const persistEmpresa = async (
  client: PoolClient,
  account: AuthenticatedAccount,
  company: EmpresaCreateInput,
  queueCandidate: QueueCandidate,
) => {
  const code = company.codigo?.trim() || null;
  company.perfil_visita = normalizeVisitProfile(company.perfil_visita ?? null);

  const inserted = await client.query<{ data: Record<string, unknown> }>(
    `INSERT INTO public.empresas (
       codigo, corte, venc, valor, reajuste_pct, competencia, vidas_qtde,
       data_da_ultima_visita, cep, cnpj, empresa, pessoa, contato, grupo,
       obs_comercial, obs, regra_visita_observacao, nome_fantasia, complemento,
       perfil_visita, situacao, categoria, endereco, bairro, cidade, uf, dedupe_key
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
       $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26,
       lower(coalesce($1, '')) || '|' || lower(coalesce($11, '')) || '|' ||
       lower(coalesce($18, '')) || '|' || lower(coalesce($16, ''))
     )
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND deleted_at IS NULL DO NOTHING
     RETURNING to_jsonb(empresas) AS data`,
    [
      code, company.corte ?? null, company.venc ?? null, company.valor ?? null,
      company.reajuste_pct ?? null, company.competencia ?? null, company.vidas_qtde ?? null,
      company.data_da_ultima_visita ?? null, company.cep ?? null, company.cnpj ?? null,
      company.empresa ?? null, company.pessoa ?? null, company.contato ?? null,
      company.grupo ?? null, company.obs_comercial ?? null, company.obs ?? null,
      company.regra_visita_observacao ?? null, company.nome_fantasia ?? null,
      company.complemento ?? null, company.perfil_visita ?? null, company.situacao,
      company.categoria ?? null, company.endereco ?? null, company.bairro ?? null,
      company.cidade ?? null, company.uf ?? null,
    ],
  );

  const created = inserted.rows[0];
  if (!created) return { kind: "duplicate" as const };

  const empresaId = String(created.data.id);
  await writeAudit(client, account, "empresas", "INSERT", empresaId, null, created.data);
  let queueRegistration: QueueRegistration = queueCandidate.registered
    ? { registered: false, reason: "OUTSIDE_FEATURE_SCOPE" }
    : queueCandidate;

  if (queueCandidate.registered) {
    const settingsResult = await client.query<{
      feature_start_at: Date;
      default_waiting_days: number;
    }>(
      `SELECT feature_start_at, default_waiting_days
       FROM public.queue_release_settings
       WHERE id = true
       FOR SHARE`,
    );
    const settings = settingsResult.rows[0];
    if (!settings) throw new Error("Queue release settings are missing from the imported database");
    const createdAt = new Date(String(created.data.created_at)).getTime();
    const featureStartAt = new Date(settings.feature_start_at).getTime();
    if (!Number.isFinite(createdAt) || !Number.isFinite(featureStartAt)) {
      throw new Error("Queue release settings or company creation timestamp is invalid");
    }

    if (createdAt >= featureStartAt) {
      const waitingDays = settings.default_waiting_days;
      if (!Number.isInteger(waitingDays) || waitingDays <= 0) {
        throw new Error(`Queue release default_waiting_days is invalid: ${waitingDays}`);
      }
      const queueResult = await client.query<{ data: Record<string, unknown> }>(
        `WITH queue_inputs AS (
           SELECT $2::date AS data_contrato,
                  ((($2::date::timestamp + interval '12 hours') + make_interval(days => $3)) AT TIME ZONE 'UTC') AS eligible_at
         ), inserted_queue AS (
           INSERT INTO public.queue_release_controls (
             empresa_id, codigo, empresa, cnpj, data_contrato,
             waiting_days_snapshot, eligible_at, state,
             manual_override_by, manual_override_at
           )
           SELECT $1::uuid, e.codigo, e.empresa, e.cnpj, v.data_contrato,
                  $3::integer, v.eligible_at,
                  CASE
                    WHEN v.eligible_at < TIMESTAMPTZ '2026-06-02 00:00:00-03' THEN 'READY_AUTO'
                    WHEN v.eligible_at <= now() THEN 'RELEASE_PENDING'
                    ELSE 'PENDING_WAIT'
                  END,
                  $4::uuid, now()
           FROM public.empresas e CROSS JOIN queue_inputs v
           WHERE e.id = $1::uuid
           RETURNING to_jsonb(queue_release_controls) AS data
         )
         SELECT data FROM inserted_queue`,
        [empresaId, queueCandidate.dataContrato, waitingDays, account.id],
      );
      const queueControl = queueResult.rows[0]?.data;
      if (!queueControl) throw new Error(`Queue control was not created for company ${empresaId}`);
      await client.query(
        `INSERT INTO public.queue_release_events (empresa_id, event_type, payload, created_by)
         VALUES ($1::uuid, 'NEW_COMPANY_WAITING', $2::jsonb, $3::uuid)`,
        [empresaId, JSON.stringify({
          codigo: queueControl.codigo,
          empresa: queueControl.empresa,
          data_contrato: queueControl.data_contrato,
          eligible_at: queueControl.eligible_at,
          waiting_days: queueControl.waiting_days_snapshot,
          actor_name: account.display_name ?? account.nome ?? "",
        }), account.id],
      );
      queueRegistration = { registered: true, reason: "REGISTERED" };
    }
  }

  return { kind: "created" as const, data: created.data, queueRegistration };
};
