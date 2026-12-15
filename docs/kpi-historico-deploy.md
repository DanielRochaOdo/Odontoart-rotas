# Publicação do histórico KPI por código

A coluna Histórico depende do frontend atualizado e do novo endpoint da API. O build local não atualiza a API Linux nem confirma a publicação do site. Execute os comandos abaixo somente depois de o código desta funcionalidade ter sido integrado em `main`.

Não há migration nem function SQL/Edge nova. A alteração usa o histórico mensal já existente. O worker e o banco não precisam ser recriados para esta funcionalidade.

## Atualização da API Linux pelo operador

O bloco interrompe em qualquer erro e recusa atualizar um checkout com alterações locais, preservando esses arquivos para revisão pelo operador. Não descarta, sobrescreve ou guarda alterações automaticamente. As credenciais continuam no arquivo `server/.env` existente.

```bash
(
  set -euo pipefail
  cd /home/odontoart/odontoart-rotas-main
  test "$(git branch --show-current)" = main
  if [ -n "$(git status --porcelain --untracked-files=normal)" ]; then
    printf '%s\n' 'Atualização interrompida: existem alterações locais. Revise e preserve esses arquivos antes de continuar.' >&2
    git status --short
    exit 1
  fi
  git pull --ff-only origin main
  git grep -q '/api/kpi/codes/:codigo/history' -- server/src/routes/kpiSync.ts

  cd server
  kpi_project=odontoart-native-prod-20261201
  kpi_compose=(docker compose -p "$kpi_project" --env-file .env -f compose.yaml -f compose.api-edge.yaml)
  test "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$kpi_project-api-public-1")" = "$kpi_project"
  "${kpi_compose[@]}" config --quiet
  docker exec "$kpi_project-api-edge-1" nginx -t
  "${kpi_compose[@]}" build api-public
  "${kpi_compose[@]}" up -d --no-deps --wait --wait-timeout 180 api-public
  docker exec "$kpi_project-api-edge-1" nginx -s reload

  curl --fail --show-error --connect-timeout 5 --max-time 10 \
    https://api.rotas.odontoart.com:8443/health/ready
  printf '\n'
  docker exec -i "$kpi_project-api-public-1" node --input-type=module <<'JS'
const response = await fetch('http://127.0.0.1:3000/api/kpi/codes/1040/history');
const body = await response.json();
if (response.status !== 401 || body.code !== 'SESSION_INVALID') {
  throw new Error(`Verificação da rota falhou: HTTP ${response.status}, ${JSON.stringify(body)}`);
}
console.log('Rota de histórico disponível e protegida por autenticação.');
JS
  "${kpi_compose[@]}" ps api-public api-edge
)
```

Se houver falha, examine o diagnóstico antes de repetir a atualização:

```bash
docker logs --since 10m --tail 100 odontoart-native-prod-20261201-api-public-1
docker logs --since 10m --tail 100 odontoart-native-prod-20261201-api-edge-1
```

## Interface e verificação funcional

Publique na Vercel o commit de `main` que contém a funcionalidade ou confira a conclusão do deploy automático desse commit, caso a integração Git esteja habilitada. A publicação da API deve estar concluída antes da verificação funcional da interface.

1. Entre no KPI com um perfil autorizado e abra o ícone da coluna Histórico de um código conhecido.
2. Confira a identificação da empresa, os 12 meses até o mês atual, os status registrados, as lacunas e as leituras parciais.
3. Feche a janela, altere o filtro mensal do KPI e abra o mesmo código. O intervalo do histórico deve continuar terminando no mês atual.
4. Passe pelos pontos do gráfico e abra Detalhes por mês. Confira um mês com dados diretamente com a leitura mensal do código; um mês sem dados deve permanecer sem status.
5. Verifique abertura e fechamento por botão e Escape, incluindo uma tela de celular.

O teste de HTTP 401 acima confirma apenas a existência e proteção da rota. Os dados autenticados e o deploy completo ficam confirmados somente após a verificação funcional no ambiente publicado.

## Validação local

- Builds do frontend e da API e ESLint dos arquivos alterados passaram.
- Os nove testes de `npm run test:kpi-monthly` passaram, incluindo janela de 12 meses, mudança de ano, limite do mês em Fortaleza, status neutro com zero, meses sem dados, substituição de leituras, isolamento por código, dados parciais, autenticação e permissões.
- Navegador local com respostas simuladas: uma única linha, 12 meses visíveis, pontos coloridos por status, lacunas, tooltip e detalhes por mês. Alterar o filtro para setembro de 2025 manteve o histórico até dezembro de 2026, o mês atual da validação.
- Temas claro/escuro e larguras de 1280, 375 e 320 px conferidos; sem transbordamento horizontal na página ou no diálogo. Escape devolveu o foco ao ícone que abriu a janela.
- Estados vazio e erro, carregamento e fechamento durante uma consulta lenta conferidos; a resposta atrasada de outro código não substituiu o histórico aberto.

Essas verificações usam dados isolados e não confirmam deploy remoto.
