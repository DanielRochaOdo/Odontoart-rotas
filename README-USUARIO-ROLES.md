# Guia Rapido do Sistema (por Perfil)

Este guia explica, de forma simples, o que cada perfil pode fazer no sistema.

## Perfil: ADMIN e módulo Sync

- ADMIN possui os mesmos privilégios operacionais de SUPERVISOR.
- Somente ADMIN acessa o módulo **Sync**, pela rota `/sync`, no menu principal ou em **Mais** no celular.
- A antiga aba Sincronização ERP foi removida de Configurações. As APIs de sincronização também exigem ADMIN, inclusive quando existe uma liberação anterior válida.
- ADMIN não aparece como opção de criação ou alteração de perfil no sistema. A atribuição e a remoção desse perfil são feitas exclusivamente por SQL com a credencial proprietária do banco.
- Supervisores e assistentes não podem alterar dados ou credenciais de uma conta ADMIN pela API de usuários.
- O Sync usa apenas a sessão autenticada do ADMIN, sem senha adicional de liberação. A restrição é verificada em todas as rotas da API.
- “Sincronizar todas” consulta todos os códigos cadastrados. A execução continua no servidor ao sair da tela, com histórico, detalhes por código e reprocessamento explícito de falhas.
- A migration `020_general_erp_sync.sql` registra execuções e reajustes dos planos 2, 18, 19 e 20. Nos códigos compartilhados e filiais, nomes, endereços e informações operacionais de cada unidade são preservados, inclusive com Obs vazia; Vidas Qtde. usa AssociadoTotal, como o KPI. Nome e endereço do ERP são aplicados somente ao cadastro único sem identificação de filial.

Para atribuir o perfil no PostgreSQL nativo, aplique a migration `019_admin_role.sql` e execute [definir_admin.sql](docs/sql/definir_admin.sql), substituindo o e-mail indicado. Nenhuma conta é promovida pela migration. O script encerra as sessões da conta para que ela entre novamente com o novo perfil.

Esta etapa separa o módulo e suas permissões, preservando a operação atual por códigos/arquivo. A sincronização geral em segundo plano, a persistência dos reajustes e a tela aprovada de acompanhamento serão implementadas na etapa seguinte.

## Como usar este guia
- Se o modulo aparece no seu menu, voce pode usar.
- Se o modulo nao aparece, seu perfil nao tem acesso (ou e acesso de consulta por link direto).
- Em caso de duvida, fale com um supervisor.

## Perfil: VENDEDOR

### Dashboard
- Acompanha seus numeros (visitas, vidas, resultados do periodo).

### Agenda (menu "Agenda")
- Ve as visitas que ja estao programadas.
- Consulta detalhes de cada visita.

### Aceite digital
- Registra o total de vidas do dia.
- Ve se existe pendencia de registro.

### Pre-cadastro
- Envia novas empresas para aprovacao.
- Acompanha status: pendente, aprovado ou reprovado.

### Sem acesso
- Rotas (planejamento)
- Empresas
- Logs
- Configuracoes

## Perfil: ASSISTENTE

### Dashboard
- Ve indicadores da equipe.
- Usa filtros por supervisor, vendedor e periodo.

### Rotas (menu "Rotas")
- Filtra empresas da base.
- Gera visitas para vendedores.
- Organiza planejamento de roteiro.

### Agenda (menu "Agenda")
- Acompanha visitas geradas.
- Ajusta vendedor e data da visita.

### Rotas no mapa (dentro de Rotas)
- Apoia a montagem de rotas pelo mapa.
- Ajuda na distribuicao das visitas por area.

### Pre-cadastro
- Analisa pre-cadastros enviados por vendedores.
- Aprova ou reprova cada solicitacao.

### Empresas
- Consulta empresas cadastradas.
- Cadastra novas empresas.
- Nao edita cadastro existente (edicao e do supervisor).

### Aceite digital (consulta)
- Pode consultar resumo do aceite digital da equipe.
- Normalmente esse acesso e por link direto (`/aceite-digital`).

### Sem acesso
- Logs
- Configuracoes

## Perfil: SUPERVISOR

### Dashboard
- Ve indicadores da equipe e por vendedor.
- Acompanha desempenho por periodo.

### Rotas (menu "Rotas")
- Planeja visitas por filtros e vendedores.
- Gera visitas para execucao.

### Agenda (menu "Agenda")
- Acompanha e ajusta visitas da equipe.
- Pode gerenciar instrucoes de visita.

### Rotas no mapa (dentro de Rotas)
- Organiza rotas geograficamente.
- Apoia distribuicao e ajuste de roteiro.

### Aceite digital (consulta)
- Consulta resumo do aceite digital da equipe.
- Normalmente esse acesso e por link direto (`/aceite-digital`).

### Pre-cadastro
- Aprova ou reprova pre-cadastros.

### Empresas
- Consulta, cadastra e edita empresas.
- Faz ajustes de dados de cadastro.

### Logs
- Ve historico de alteracoes do sistema.

### Configuracoes
- Gerencia usuarios e perfis (supervisor, assistente, vendedor).

## Resumo rapido
- Vendedor: foco em executar visitas, registrar aceite digital e enviar pre-cadastro.
- Assistente: foco em operacao da equipe, planejamento e aprovacao de pre-cadastro.
- Supervisor: gestao completa, incluindo configuracoes, logs e edicao completa de empresas.
