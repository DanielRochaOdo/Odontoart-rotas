# Filtros de Rotas

A API aceita seleções grandes sem os antigos limites de 200 opções por coluna e 100 supervisores. A tela mostra até 10 tags com Ver mais/Ver menos. Limpar remove apenas as opções retornadas pela pesquisa, mantém o seletor aberto e preserva o termo pesquisado. Selecionar todos preserva seleções fora da pesquisa.

O frontend local encaminha `/api/` à API remota. Atualizar o frontend ou executar o build local do servidor não publica a correção nessa API.

## Publicar a API no Linux

Execute no servidor que já hospeda o projeto `odontoart-native-prod-20261201`, após terminar qualquer sincronização em andamento. O bloco usa um subshell para interromper os próximos passos em caso de falha sem encerrar a sessão SSH.

```bash
(
  set -euo pipefail
  cd /home/odontoart/odontoart-rotas-main
  test "$(git branch --show-current)" = main
  git pull --ff-only origin main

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

Apenas a consulta de readiness é repetida enquanto o gateway recarrega; as falhas permanecem visíveis. Não há repetição automática do build, atualização ou reinício dos serviços. Se o bloco falhar, consulte os logs antes de continuar:

```bash
docker logs --since 10m --tail 100 odontoart-native-prod-20261201-api-public-1
docker logs --since 10m --tail 100 odontoart-native-prod-20261201-api-edge-1
```

Não há migration nova. Não execute o script de deploy de KPI para esta correção, pois ele também executa migrations e atualiza o worker. Se a API apontar migrations anteriores ausentes ou divergentes, resolva esse diagnóstico antes de prosseguir; esta mudança não altera o histórico de migrations.

## Publicar e conferir a interface

Para o site público, publique na Vercel o commit de `main` que contém esta correção; se a integração Git estiver configurada para deploy automático, aguarde a conclusão desse deploy. A API Linux e a interface Vercel são publicações separadas. No preview local, os arquivos já são recarregados pelo Vite.

Após o deploy da API, repita a busca com todos os grupos, confira a contagem e avance uma página. Pesquise “prefeituras” dentro do filtro e clique em Limpar: somente os resultados dessa pesquisa devem ser desmarcados, mantendo o seletor e o termo abertos. Confira também Ver mais/Ver menos.

## Validação realizada

Builds do frontend e servidor, teste `npm run test:agenda-companies` (6 testes) e verificações no navegador. Os testes usam PostgreSQL isolado e cobrem 532 grupos em 22 páginas sem duplicação, filtros combinados, 10 mil opções adicionais, valores longos, validação de entradas inválidas e autorização. O deploy remoto deve ser executado pelo operador; não foi realizado durante a preparação desta entrega.
