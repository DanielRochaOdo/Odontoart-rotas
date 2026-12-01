import { z } from "zod";

export const empresaCreateSchema = z.object({
  codigo: z.string().max(100).nullable().optional().refine(
    (value) => value === null || value === undefined || !/\.\d+$/.test(value.trim()),
    { message: "O código da empresa não pode conter sufixo decimal." },
  ),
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
  situacao: z.string().max(100).nullable().optional().transform((value) => value ?? "Ativo"),
  categoria: z.string().max(100).nullable().optional(),
  endereco: z.string().max(500).nullable().optional(),
  bairro: z.string().max(200).nullable().optional(),
  cidade: z.string().max(200).nullable().optional(),
  uf: z.string().max(10).nullable().optional(),
}).strict();

export type EmpresaCreateInput = z.infer<typeof empresaCreateSchema>;
