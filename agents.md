# Instrução inicial

Sempre que fizer qualquer alteração no sistema, informe ao final se foi criada uma migration, uma function ou uma branch. Para cada um dos três elementos, declare se foi criado e informe seu nome; se não foi criado, escreva “Não criado”.

## Princípios obrigatórios de engenharia

- Não introduza fallbacks, supressão de erros, valores padrão silenciosos, dados obsoletos ou outras tratativas que escondam a causa real de uma falha ou possam criar inconsistências e problemas futuros.
- Em caso de falha, preserve e exponha contexto suficiente para diagnóstico; registre erros de forma acionável e corrija a causa raiz. Só implemente recuperação automática quando ela for necessária ao requisito, segura, explícita, observável e documentada; ela nunca deve mascarar a falha.
- Toda refatoração e implementação deve seguir consistentemente SOLID, KISS, DRY e YAGNI. Prefira a solução mais simples que atenda aos requisitos, evite duplicação e abstrações desnecessárias e mantenha responsabilidades claras.

## Publicação no servidor Linux

- O usuário executa pessoalmente os comandos de deploy no servidor Linux.
- Não solicitar acesso SSH, usuário, host, porta, chave ou senha para realizar o deploy e não executar o deploy remoto pelo usuário.
- Preparar e validar a correção, enviar o PR para `main` conforme solicitado e fornecer os comandos completos de atualização e verificação para o usuário executar.
- Distinguir claramente alterações locais, PR aberto, merge em `main` e deploy efetivamente confirmado. Um build local ou merge não confirma a atualização da API remota.
- Os comandos devem preservar alterações locais do servidor, interromper em caso de erro e atualizar somente os serviços necessários à correção.
