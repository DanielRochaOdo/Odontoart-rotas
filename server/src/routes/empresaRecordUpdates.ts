import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { normalizeVisitProfile, profileHasCustomTimes } from "../perfilVisita.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const paramsSchema = z.object({ id: z.uuid() }).strict();
const updateSchema = z.object({
  codigo: z.string().max(100).nullable().optional(),
  corte: z.number().finite().nullable().optional(),
  venc: z.number().finite().nullable().optional(),
  valor: z.number().finite().nullable().optional(),
  reajuste_pct: z.number().finite().nullable().optional(),
  competencia: z.string().max(20).nullable().optional(),
  vidas_qtde: z.number().finite().nullable().optional(),
  data_da_ultima_visita: z.iso.datetime().nullable().optional(),
  cep: z.string().max(20).nullable().optional(),
  cnpj: z.string().max(30).nullable().optional(),
  empresa: z.string().max(500).nullable().optional(),
  pessoa: z.string().max(500).nullable().optional(),
  contato: z.string().max(500).nullable().optional(),
  grupo: z.string().max(200).nullable().optional(),
  obs_comercial: z.string().max(10_000).nullable().optional(),
  obs: z.string().max(10_000).nullable().optional(),
  regra_visita_observacao: z.string().max(50).nullable().optional(),
  nome_fantasia: z.string().max(500).nullable().optional(),
  complemento: z.string().max(300).nullable().optional(),
  perfil_visita: z.string().max(500).nullable().optional(),
  situacao: z.string().max(100).nullable().optional(),
  categoria: z.string().max(100).nullable().optional(),
  endereco: z.string().max(500).nullable().optional(),
  bairro: z.string().max(200).nullable().optional(),
  cidade: z.string().max(200).nullable().optional(),
  uf: z.string().max(10).nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, {
  message: "Informe ao menos um campo para atualizar.",
});

const updateColumns = {
  codigo: "codigo",
  corte: "corte",
  venc: "venc",
  valor: "valor",
  reajuste_pct: "reajuste_pct",
  competencia: "competencia",
  vidas_qtde: "vidas_qtde",
  data_da_ultima_visita: "data_da_ultima_visita",
  cep: "cep",
  cnpj: "cnpj",
  empresa: "empresa",
  pessoa: "pessoa",
  contato: "contato",
  grupo: "grupo",
  obs_comercial: "obs_comercial",
  obs: "obs",
  regra_visita_observacao: "regra_visita_observacao",
  nome_fantasia: "nome_fantasia",
  complemento: "complemento",
  perfil_visita: "perfil_visita",
  situacao: "situacao",
  categoria: "categoria",
  endereco: "endereco",
  bairro: "bairro",
  cidade: "cidade",
  uf: "uf",
} as const;

export const registerEmpresaRecordUpdateRoutes = (app: FastifyInstance, database: Pool) => {
  app.patch("/api/empresas/:id/record", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role)) {
      return reply.code(403).send({ code: "EMPRESA_UPDATE_FORBIDDEN", message: "Apenas supervisores podem editar empresas." });
    }

    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "INVALID_EMPRESA_ID", message: "Identificador da empresa inválido." });
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_EMPRESA_UPDATE",
        message: "Os dados da empresa são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }

    const updates = { ...parsed.data };
    if (updates.perfil_visita !== undefined) updates.perfil_visita = normalizeVisitProfile(updates.perfil_visita);
    const entries = Object.entries(updates).filter(([key]) => key in updateColumns) as Array<[keyof typeof updateColumns, unknown]>;
    const result = await withTransaction(database, async (client) => {
      const previousResult = await client.query<{ data: Record<string, unknown> }>(
        `SELECT to_jsonb(e) AS data
         FROM public.empresas e
         WHERE e.id = $1::uuid AND e.deleted_at IS NULL
         FOR UPDATE`,
        [params.data.id],
      );
      const previous = previousResult.rows[0];
      if (!previous) return { kind: "not-found" as const };

      const profileChanged = updates.perfil_visita !== undefined
        && previous.data.perfil_visita !== updates.perfil_visita;
      let companyData = previous.data;
      if (entries.length > 0) {
        const values: unknown[] = [params.data.id];
        const assignments = entries.map(([key, value]) => {
          values.push(value);
          return `${updateColumns[key]} = $${values.length}`;
        });
        const changedConditions = entries.map(([key], index) =>
          `${updateColumns[key]} IS DISTINCT FROM $${index + 2}`,
        );
        assignments.push("updated_at = now()");
        const updatedResult = await client.query<{ data: Record<string, unknown> }>(
          `UPDATE public.empresas e
           SET ${assignments.join(", ")}
           WHERE e.id = $1::uuid AND (${changedConditions.join(" OR ")})
           RETURNING to_jsonb(e) AS data`,
          values,
        );
        const updated = updatedResult.rows[0];
        if (updated) {
          companyData = updated.data;
          await writeAudit(client, account, "empresas", "UPDATE", params.data.id, previous.data, updated.data);
        }

        if (profileChanged) {
          const profile = companyData.perfil_visita as string | null;
          const profileOptions = profileHasCustomTimes(profile) ? profile : null;
          const visitUpdates = await client.query<{
            id: string;
            old_data: Record<string, unknown>;
            new_data: Record<string, unknown>;
          }>(
            `WITH previous_visits AS MATERIALIZED (
               SELECT v.id, to_jsonb(v) AS old_data
               FROM public.visits v
               WHERE v.empresa_id = $1::uuid
                 AND (v.perfil_visita IS DISTINCT FROM $2
                   OR v.perfil_visita_opcoes IS DISTINCT FROM $3)
               ORDER BY v.id
               FOR UPDATE
             ), updated_visits AS (
               UPDATE public.visits v
               SET perfil_visita = $2,
                   perfil_visita_opcoes = $3,
                   updated_at = now()
               FROM previous_visits p
               WHERE v.id = p.id
               RETURNING v.id, to_jsonb(v) AS new_data
             )
             SELECT u.id, p.old_data, u.new_data
             FROM updated_visits u
             JOIN previous_visits p USING (id)
             ORDER BY u.id`,
            [params.data.id, profile, profileOptions],
          );
          for (const visit of visitUpdates.rows) {
            await writeAudit(client, account, "visits", "UPDATE", visit.id, visit.old_data, visit.new_data);
          }
        }
      }

      return { kind: "saved" as const, data: companyData };
    });

    if (result.kind === "not-found") return reply.code(404).send({ code: "EMPRESA_NOT_FOUND", message: "Empresa não encontrada." });
    return reply.send({ data: result.data });
  });
};
