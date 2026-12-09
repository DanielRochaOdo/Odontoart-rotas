import { hasSupervisorAccess } from "../roles.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { normalizeVisitProfile, profileHasCustomTimes } from "../perfilVisita.js";
import { withTransaction } from "../transaction.js";
import { requireAuthenticatedUser, requireSameOrigin } from "./auth.js";

const paramsSchema = z.object({ empresaId: z.uuid() }).strict();
const nullableText = (max: number) => z.string().max(max).nullable();
const nullableNumber = z.number().finite().nullable();
const bodySchema = z.object({
  data_da_ultima_visita: z.iso.datetime().nullable(),
  codigo: nullableText(100),
  empresa: nullableText(500),
  pessoa: nullableText(500),
  contato: nullableText(500),
  perfil_visita: nullableText(500),
  corte: nullableNumber,
  venc: nullableNumber,
  valor: nullableNumber,
  reajuste_pct: nullableNumber,
  competencia: nullableText(20),
  cep: nullableText(20),
  endereco: nullableText(500),
  complemento: nullableText(300),
  bairro: nullableText(200),
  cidade: nullableText(200),
  uf: nullableText(10),
  supervisor: nullableText(500),
  vendedor: nullableText(500),
  grupo: nullableText(200),
  situacao: nullableText(100),
  categoria: nullableText(100),
  regra_visita_observacao: nullableText(50),
  obs_comercial: nullableText(10_000),
  obs: nullableText(10_000),
  instruction_visit_id: z.uuid().optional(),
  instructions: nullableText(5_000).optional(),
}).strict().superRefine((value, context) => {
  if ((value.instruction_visit_id === undefined) !== (value.instructions === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["instruction_visit_id"],
      message: "A visita e suas instruções devem ser informadas juntas.",
    });
  }
});

type CompanyRow = {
  id: string;
  data_da_ultima_visita: string | null;
  cod_1: string | null;
  empresa: string | null;
  cep: string | null;
  pessoa: string | null;
  contato: string | null;
  instructions: string | null;
  perfil_visita: string | null;
  corte: number | null;
  venc: number | null;
  valor: number | null;
  reajuste_pct: number | null;
  competencia: string | null;
  endereco: string | null;
  complemento: string | null;
  bairro: string | null;
  cidade: string | null;
  uf: string | null;
  supervisor: string | null;
  vendedor: string | null;
  nome_fantasia: string | null;
  grupo: string | null;
  situacao: string | null;
  categoria: string | null;
  regra_visita_observacao: string | null;
  obs_contrato_1: string | null;
  obs_comercial: string | null;
  visit_generated_at: string | null;
  created_at: string | null;
};

const companySelect = `
  SELECT (to_jsonb(e) - 'codigo' - 'obs') ||
         jsonb_build_object('cod_1', e.codigo, 'obs_contrato_1', e.obs) AS company
  FROM public.empresas e
`;

export const registerEmpresaUpdateRoutes = (app: FastifyInstance, database: Pool) => {
  app.patch("/api/empresas/:empresaId", async (request, reply) => {
    if (!requireSameOrigin(request, reply)) return;
    const account = await requireAuthenticatedUser(request, reply, database);
    if (!account) return;
    if (!hasSupervisorAccess(account.role) && account.role !== "ASSISTENTE") {
      return reply.code(403).send({
        code: "EMPRESA_UPDATE_FORBIDDEN",
        message: "Apenas supervisores e assistentes podem editar empresas.",
      });
    }

    const params = paramsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ code: "INVALID_EMPRESA_ID", message: "Identificador da empresa inválido." });
    }
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: "INVALID_EMPRESA_UPDATE",
        message: "Os dados da empresa são inválidos.",
        issues: parsed.error.issues.map(({ path, code }) => ({ path, code })),
      });
    }
    if (parsed.data.instruction_visit_id && !hasSupervisorAccess(account.role)) {
      return reply.code(403).send({
        code: "EMPRESA_INSTRUCTION_UPDATE_FORBIDDEN",
        message: "Apenas supervisores podem alterar instruções de visita.",
      });
    }

    const empresaId = params.data.empresaId;
    const values = parsed.data;
    const normalizedProfile = normalizeVisitProfile(values.perfil_visita);
    const profileOptions = profileHasCustomTimes(normalizedProfile)
      ? normalizedProfile
      : null;

    const result = await withTransaction(database, async (client) => {
      const previous = await client.query<{ data: Record<string, unknown> }>(
        `SELECT to_jsonb(e) AS data
         FROM public.empresas e
         WHERE e.id = $1::uuid AND e.deleted_at IS NULL
         FOR UPDATE`,
        [empresaId],
      );
      const previousCompany = previous.rows[0];
      if (!previousCompany) return { kind: "not-found" as const };

      const updated = await client.query<{ data: Record<string, unknown> }>(
        `UPDATE public.empresas AS e
         SET data_da_ultima_visita = $2::timestamptz,
             codigo = $3, empresa = $4, pessoa = $5, contato = $6,
             perfil_visita = $7, corte = $8, venc = $9, valor = $10,
             reajuste_pct = $11, competencia = $12, cep = $13, endereco = $14,
             complemento = $15, bairro = $16, cidade = $17, uf = $18,
             supervisor = $19, vendedor = $20, grupo = $21, situacao = $22,
             categoria = $23, regra_visita_observacao = $24,
             obs_comercial = $25, obs = $26, updated_at = now()
         WHERE e.id = $1::uuid
           AND (e.data_da_ultima_visita IS DISTINCT FROM $2::timestamptz
             OR e.codigo IS DISTINCT FROM $3 OR e.empresa IS DISTINCT FROM $4
             OR e.pessoa IS DISTINCT FROM $5 OR e.contato IS DISTINCT FROM $6
             OR e.perfil_visita IS DISTINCT FROM $7 OR e.corte IS DISTINCT FROM $8
             OR e.venc IS DISTINCT FROM $9 OR e.valor IS DISTINCT FROM $10
             OR e.reajuste_pct IS DISTINCT FROM $11 OR e.competencia IS DISTINCT FROM $12
             OR e.cep IS DISTINCT FROM $13 OR e.endereco IS DISTINCT FROM $14
             OR e.complemento IS DISTINCT FROM $15 OR e.bairro IS DISTINCT FROM $16
             OR e.cidade IS DISTINCT FROM $17 OR e.uf IS DISTINCT FROM $18
             OR e.supervisor IS DISTINCT FROM $19 OR e.vendedor IS DISTINCT FROM $20
             OR e.grupo IS DISTINCT FROM $21 OR e.situacao IS DISTINCT FROM $22
             OR e.categoria IS DISTINCT FROM $23
             OR e.regra_visita_observacao IS DISTINCT FROM $24
             OR e.obs_comercial IS DISTINCT FROM $25 OR e.obs IS DISTINCT FROM $26)
         RETURNING to_jsonb(e) AS data`,
        [
          empresaId,
          values.data_da_ultima_visita,
          values.codigo,
          values.empresa,
          values.pessoa,
          values.contato,
          normalizedProfile,
          values.corte,
          values.venc,
          values.valor,
          values.reajuste_pct,
          values.competencia,
          values.cep,
          values.endereco,
          values.complemento,
          values.bairro,
          values.cidade,
          values.uf,
          values.supervisor,
          values.vendedor,
          values.grupo,
          values.situacao,
          values.categoria,
          values.regra_visita_observacao,
          values.obs_comercial,
          values.obs,
        ],
      );
      if (updated.rows[0]) {
        await writeAudit(client, account, "empresas", "UPDATE", empresaId, previousCompany.data, updated.rows[0].data);
      }

      if (normalizedProfile !== previousCompany.data.perfil_visita) {
        const affectedVisits = await client.query<{
          id: string;
          old_data: Record<string, unknown>;
          new_data: Record<string, unknown>;
        }>(
          `WITH previous_visits AS MATERIALIZED (
             SELECT v.id, to_jsonb(v) AS old_data
             FROM public.visits v
             WHERE v.empresa_id = $1::uuid
               AND v.completed_at IS NULL
               AND (v.perfil_visita IS DISTINCT FROM $2
                 OR v.perfil_visita_opcoes IS DISTINCT FROM $3)
             ORDER BY v.id
             FOR UPDATE
           ), updated_visits AS (
             UPDATE public.visits AS v
             SET perfil_visita = $2,
                 perfil_visita_opcoes = $3,
                 updated_at = now()
             FROM previous_visits p
             WHERE v.id = p.id
             RETURNING v.id, to_jsonb(v) AS new_data
           )
           SELECT updated_visits.id, previous_visits.old_data, updated_visits.new_data
           FROM updated_visits
           JOIN previous_visits USING (id)
           ORDER BY updated_visits.id`,
          [empresaId, normalizedProfile, profileOptions],
        );
        for (const visit of affectedVisits.rows) {
          await writeAudit(client, account, "visits", "UPDATE", visit.id, visit.old_data, visit.new_data);
        }
      }

      if (values.instruction_visit_id && values.instructions !== undefined) {
        const previousInstruction = await client.query<{
          instructions: string | null;
          data: Record<string, unknown>;
        }>(
          `SELECT v.instructions, to_jsonb(v) AS data
           FROM public.visits v
           WHERE v.id = $1::uuid
             AND v.empresa_id = $2::uuid
             AND v.completed_at IS NULL
           FOR UPDATE`,
          [values.instruction_visit_id, empresaId],
        );
        const previousVisit = previousInstruction.rows[0];
        if (!previousVisit) {
          throw new Error(`The selected active visit ${values.instruction_visit_id} does not belong to company ${empresaId}`);
        }
        const instructions = values.instructions?.trim() || null;
        if (previousVisit.instructions !== instructions) {
          const changedInstruction = await client.query<{ data: Record<string, unknown> }>(
            `UPDATE public.visits AS v
             SET instructions = $2, updated_at = now()
             WHERE v.id = $1::uuid
             RETURNING to_jsonb(v) AS data`,
            [values.instruction_visit_id, instructions],
          );
          const newData = changedInstruction.rows[0]?.data;
          if (!newData) throw new Error(`Locked visit disappeared before instruction update: ${values.instruction_visit_id}`);
          await writeAudit(client, account, "visits", "UPDATE", values.instruction_visit_id, previousVisit.data, newData);
        }
      }

      const company = await client.query<{ company: CompanyRow }>(
        `${companySelect} WHERE e.id = $1::uuid`,
        [empresaId],
      );
      if (!company.rows[0]?.company) throw new Error(`Locked company disappeared after update: ${empresaId}`);
      return { kind: "saved" as const, company: company.rows[0].company };
    });

    if (result.kind === "not-found") {
      return reply.code(404).send({ code: "EMPRESA_NOT_FOUND", message: "Empresa não encontrada." });
    }
    return reply.send({ data: result.company });
  });
};
