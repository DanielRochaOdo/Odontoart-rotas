# Odontoart Agenda+ Rotas

App web interno da Odontoart para gestao de agenda e rotas comerciais. Uso exclusivo da equipe Odontoart (sem cadastro publico).

## Stack
- Frontend: Vite + React + Tailwind
- Backend em migração: API Fastify e PostgreSQL nativos (`server/`)
- Timezone padrao: America/Fortaleza

O frontend nativo usa caminhos `/api/...` no mesmo origin; o servidor web precisa encaminhar esses caminhos à API Fastify. A migração ainda não está liberada para produção; mantenha o sistema atual em operação até a validação de staging e a janela final aprovada.

## Configuracao local
1. Instale dependencias:
   - `npm install`
2. Configure o ambiente da API seguindo `server/README.md`. As páginas usam caminhos `/api/...` no mesmo origin e não recebem credenciais Supabase no bundle do navegador.
3. Suba o app:
   - `npm run dev`

## Operação Supabase durante a migração

Os projetos Supabase atuais e suas funções permanecem intactos até a virada final. Scripts de migração e rotinas legadas ainda podem requerer credenciais Supabase em variáveis apenas de servidor; não exponha chaves de serviço em variáveis `VITE_*`.

### Keepalive legado

O repositorio possui um workflow diario em `.github/workflows/supabase-keepalive.yml` para manter o projeto Supabase Free ativo. Ele faz somente uma leitura minima, usando a chave publica `anon`, na tabela dedicada `supabase_keepalive`.

Para configurar no GitHub:
1. Acesse `Settings` > `Secrets and variables` > `Actions` no repositorio.
2. Cadastre o secret `SUPABASE_URL` com a URL do projeto Supabase.
3. Cadastre o secret `SUPABASE_ANON_KEY` com a chave publica `anon` do projeto Supabase.
4. Nao cadastre nem use `service_role` para este workflow.

A tabela e a politica RLS ficam em `supabase/migrations/2026072202_supabase_keepalive.sql`. O workflow executa diariamente às 03:17 UTC (`17 3 * * *`) e tambem pode ser iniciado manualmente pela aba `Actions`.

## Supabase (migrations)
Os scripts SQL ficam em `supabase/migrations`.
- `2026022401_profiles.sql` cria a tabela `profiles`.
- `2026022402_agenda_routes_rls.sql` cria `agenda`, `routes`, `route_stops`, helpers e politicas RLS.

## Importacao XLSX
- Arquivo esperado: `data/agenda.xlsx` (aba ` BASE`).
- Executar: `npm run import:agenda`.
- O script cria `dedupe_key` (empresa + nome_fantasia + data + vendedor) e evita duplicacoes.

## Roles (MVP)
- VENDEDOR: somente leitura (dados proprios, ate hoje).
- SUPERVISOR: CRUD completo de agendas/rotas e visao total.
- ASSISTENTE: CRUD completo de agendas/rotas e visao total.

## RLS (MVP)
- `agenda`: VENDEDOR so le seus registros (vendedor ou consultor) ate hoje, SUPERVISOR/ASSISTENTE com CRUD total.
- `routes` e `route_stops`: VENDEDOR ve apenas rotas atribuídas, SUPERVISOR/ASSISTENTE com CRUD total.

## Observacao
O app e Odontoart-only. Multi-tenant esta desativado, mas campos `company_id` estao previstos para evolucao futura.

## Modulos (MVP)
- Dashboard com indicadores (hoje/semana/mes), situacao e distribuicao por cidade/UF.
- Agenda (tabela com filtros em header, date range, chips e exportacao CSV).
- Rotas (CRUD de rotas/paradas, abertura em Google Maps/Waze).
