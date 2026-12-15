# KPI mensal

## Regras dos dados

- Cada intervalo é dividido pelos limites reais do calendário. Exemplo: 01/01/2026 a 15/04/2026 produz janeiro, fevereiro, março e abril até o dia 15.
- Existe um resultado por código e competência. Uma nova leitura do mesmo mês substitui entradas, saídas, categoria e intervalo, inclusive se os valores não mudaram. Não há soma entre sincronizações.
- Consultar um intervalo menor de um mês também substitui a leitura anterior daquele mês. O período efetivamente consultado fica registrado; a tela sinaliza dados parciais.
- A categoria atual de todos os cadastros vinculados a um código vem da competência mais recente salva. Uma consulta antiga não regride a categoria e um intervalo com vários meses usa a categoria do último mês, não a soma do intervalo.
- Quantidade atual de vidas continua vindo de AssociadoTotal, validado como inteiro não negativo. Valores ausentes ou inválidos são erros, não zero.

## Consulta e gráficos

`GET /api/kpi/monthly-dashboard?competence=YYYY-MM-01` exige sessão autenticada com acesso ao KPI (admin, supervisor ou assistente). Uma única consulta SQL retorna os códigos daquele mês e os agregados dos 12 meses terminando na referência selecionada.

Os cards, detalhes, tabela e a aba `kpi` do Excel usam o mês selecionado. Os três gráficos anuais (status, vidas ativas e entradas x saídas) usam janeiro a dezembro do ano vigente em America/Fortaleza, independentemente desse filtro. Para isso, a tela consulta separadamente a referência dezembro do ano vigente, usando a API existente. Alterar ou limpar o filtro mensal não recarrega nem remove os gráficos anuais. Uma nova sincronização atualiza ambas as consultas. A aba `historico_mensal` do Excel acompanha os gráficos anuais.

Os gráficos de status contam códigos únicos por mês; entradas e saídas são somadas entre códigos únicos da competência. Nenhuma soma considera filiais como códigos adicionais. Meses sem registros retornam null, enquanto um mês consultado sem movimentação retorna zero.

O gráfico de vidas ativas usa `received_value.associado_total` dos itens das execuções concluídas com sucesso. Para cada mês de registro (America/Fortaleza), utiliza a última execução completa com todos os códigos e valores válidos. O total soma uma vez cada código. A data dessa leitura aparece no tooltip. Execuções incompletas, com falhas ou sem valores válidos não substituem uma leitura completa. Leituras que atravessam a virada do mês não são tratadas como uma carteira mensal completa.

**Limitação confirmada:** BuscaEmpresas não fornece AssociadoTotal por data histórica. Uma consulta de janeiro executada em dezembro registra o total atual em dezembro; não preenche janeiro. Meses sem uma leitura real salva permanecem sem dados. A última leitura de um mês não deve ser interpretada como fechamento no último dia: sua data é exibida explicitamente.

Os componentes usam Recharts 3.11.3, seguindo o guia fornecido e as imagens: fundo preto, linhas retas, marcadores circulares com borda cinza, grade horizontal e legenda inferior. As cores de status foram extraídas da imagem: #1f4e94, #3a843f, #ac4f23, #d9a337 e #7849d1. Eixos e curvas se ajustam aos dados reais; os valores ilustrativos das imagens não são dados de produção. Documentação: https://recharts.github.io/en-US/api/Line/.

Os três gráficos ocupam a largura disponível nos cards, sem largura mínima fixa ou rolagem interna. Os 12 meses permanecem visíveis. Em cards estreitos, os nomes dos meses ficam na vertical, as legendas podem ocupar mais de uma linha e os espaçamentos diminuem; o ano continua identificado no título ou na descrição. A adaptação considera a largura real do card, incluindo mudanças no menu lateral.

## Implantação e validação

### Histórico por código

A coluna **Histórico**, em **Movimentação por código**, abre o histórico individual em um diálogo. O gráfico tem uma única linha, com meses no eixo horizontal e status no vertical; as cores dos pontos são as mesmas da evolução mensal por status. A consulta só acontece ao abrir o histórico.

`GET /api/kpi/codes/:codigo/history` exige as mesmas permissões do KPI e retorna exatamente 12 competências em ordem cronológica, terminando no mês atual em `America/Fortaleza`. O endpoint não aceita filtros de período: alterar o mês selecionado na tela não altera essa janela. A consulta usa o registro de `kpi_movimentos_mensais` de cada competência, sem somar sincronizações ou repetir o status atual nos meses anteriores.

Meses sem registro retornam valores nulos e interrompem a linha; **Neutro** continua sendo um status registrado, inclusive quando entradas e saídas são zero. Leituras incompletas ou sem cobertura comprovada são identificadas como parciais. O tooltip mostra o status, entradas, saídas, saldo, período e data de leitura. **Detalhes por mês** permite consultar os status também em texto. Falhas da consulta são exibidas no diálogo e registradas no console com o código consultado, sem reutilizar dados de outro código ou de uma abertura anterior.

Essa funcionalidade não cria migration nem function SQL/Edge. Para publicar somente a API necessária ao histórico e verificar o resultado, siga [os comandos de atualização do histórico](kpi-historico-deploy.md).

### Implantação original do KPI mensal

Aplicar `021_kpi_monthly_periods.sql` pelo migrador existente antes de iniciar a API e o worker atualizados. A migration adiciona a cobertura do período, preenche-a a partir das execuções vinculadas quando conhecida e cria um índice para as leituras concluídas. Não reescreve migrations já aplicadas nem cria function SQL.

`npm run test:kpi-monthly` verifica divisão mensal, ano bissexto, contagens inválidas, substituição, proteção da categoria atual, códigos compartilhados por filiais, filtro mensal, lacunas e posição mensal de vidas com base na data real do registro.

O comando de teste usa `--no-wasm-code-gc` somente no processo de testes para evitar o abort nativo de V8 ao abrir e fechar instâncias PGlite no Node 24 ([nodejs/node#66366](https://github.com/nodejs/node/issues/66366)). Não altera a execução da API ou do worker nem ignora erros ou asserções dos testes.

No servidor Linux, aguardar o término de qualquer sincronização em andamento e executar:

```bash
cd /home/odontoart/odontoart-rotas-main
git pull --ff-only origin main
bash server/scripts/deploy-admin-sync.sh /home/odontoart/odontoart-backups
```

O script existente foi atualizado para a migration 021 e verifica sua aplicação. A atualização inclui API e worker; publicar apenas o frontend não ativa a nova consulta mensal.
