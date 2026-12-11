# Correção do filtro Flag supervisor

Ao selecionar uma faixa, a API restringia o histórico ao supervisor/admin logado, enquanto a flag exibida consultava todos os supervisores. Isso podia retornar uma lista vazia mesmo havendo visitas realizadas.

A consulta agora considera a maior `visit_date` entre as visitas realizadas de qualquer supervisor, excluindo registros apagados e marcados como não realizados. O horário de registro não substitui a data da visita. As faixas são 0–90 dias (verde), 91–180 (amarelo), acima de 180 (vermelho) e sem histórico (cinza), no fuso `America/Fortaleza`. A interface não reaplica o filtro depois da paginação.

A consulta executada pelo usuário no banco retornou 821 visitas de supervisores: 817 realizadas, nenhuma não realizada e quatro pendentes, em 260 empresas visitadas. Esses totais confirmam a existência de histórico, mas não determinam a quantidade de empresas disponível em cada faixa: situação, fila e demais filtros continuam sendo aplicados.

## Publicar a API

O usuário executa o deploy no Linux, após o merge do PR em `main` e após terminar qualquer sincronização em andamento. Atualizar o frontend local não atualiza a API remota.

```bash
(
  set -euo pipefail
  cd /home/odontoart/odontoart-rotas-main
  test "$(git branch --show-current)" = main
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    printf 'Há alterações locais no servidor. Revise git status antes de atualizar.\n' >&2
    exit 1
  fi
  git pull --ff-only origin main
  git log -1 --oneline

  cd server
  rotas_project=odontoart-native-prod-20261201
  rotas_compose=(docker compose -p "$rotas_project" --env-file .env -f compose.yaml -f compose.api-edge.yaml)
  test "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$rotas_project-api-public-1")" = "$rotas_project"
  "${rotas_compose[@]}" config --quiet
  docker exec "$rotas_project-api-edge-1" nginx -t
  "${rotas_compose[@]}" build api-public
  "${rotas_compose[@]}" up -d --no-deps --wait --wait-timeout 180 api-public
  docker exec "$rotas_project-api-edge-1" nginx -s reload

  curl --fail --show-error --connect-timeout 5 --max-time 10 \
    --retry 10 --retry-delay 2 --retry-max-time 60 --retry-connrefused \
    https://api.rotas.odontoart.com:8443/health/ready
  printf '\n'
  "${rotas_compose[@]}" ps api-public api-edge
)
```

Somente a verificação de readiness é repetida durante a recarga do gateway. Falhas de build e atualização interrompem o comando. Não há migration ou function nova; não executar o script de deploy de KPI para esta correção.

Se houver falha, consultar o diagnóstico antes de repetir:

```bash
docker logs --since 10m --tail 100 odontoart-native-prod-20261201-api-public-1
docker logs --since 10m --tail 100 odontoart-native-prod-20261201-api-edge-1
```

## Conferir o código em execução

Este comando apenas lê os arquivos compilados do container, imprime os critérios e falha se a correção não estiver presente:

```bash
docker exec -i odontoart-native-prod-20261201-api-public-1 node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const page = readFileSync('/app/dist/routes/agendaCompanies.js', 'utf8');
const history = readFileSync('/app/dist/routes/supervisorVisitReads.js', 'utf8');
const checks = {
  considera_todos_supervisores: !page.includes("$15::text NOT IN ('SUPERVISOR', 'ADMIN')"),
  filtro_usa_data_da_visita: page.includes('ORDER BY v.visit_date DESC, v.completed_at DESC, v.id DESC'),
  flag_usa_data_da_visita: history.includes('ORDER BY v.visit_date DESC, v.completed_at DESC, v.id DESC'),
  exclui_nao_realizadas: page.includes('AND v.no_visit_reason IS NULL') && history.includes('AND v.no_visit_reason IS NULL'),
};
console.log(JSON.stringify(checks, null, 2));
assert.ok(Object.values(checks).every(Boolean), 'A API ainda não contém todos os critérios da correção.');
JS
```

## Conferir a interface

No preview local, o Vite já utiliza os arquivos locais corrigidos. No site público, conferir o deploy da Vercel para o commit de `main`; frontend e API Linux são publicações separadas.

Em Rotas, limpar os outros filtros, selecionar uma faixa de Flag supervisor e executar a busca. Comparar a flag das empresas com a faixa selecionada e avançar uma página. A situação padrão continua sendo Ativo e empresas bloqueadas pela fila continuam fora da lista.

## Validação local

`npm run test:supervisor-flags` (oito testes) e `npm run test:agenda-companies` (seis testes) passaram, assim como os builds do frontend e servidor. Os testes executam as consultas em PostgreSQL isolado e cobrem outros supervisores, limites de dias, registros atrasados, pendências, visitas não realizadas, registros apagados, autorização e paginação. Esses testes não comprovam o deploy remoto.
