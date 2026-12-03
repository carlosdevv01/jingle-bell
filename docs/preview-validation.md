# Validação controlada do Preview

Este roteiro descreve verificações futuras. Não executa deploy, chamadas a provedores, webhooks, conexões de banco ou migrations. Use exclusivamente um deployment Preview, banco descartável/isolado e credenciais Mercado Pago de teste. Nunca reutilize dados, segredos ou tokens entre ambientes.

## Variáveis

Configure segredos apenas no ambiente do processo ou no painel Vercel, sem prefixo `VITE_`:

| Variável | Development/Preview | Production |
|---|---|---|
| `DATABASE_URL` | Banco PostgreSQL isolado desse ambiente | Banco Production correto, confirmado no painel |
| `MERCADOPAGO_ENVIRONMENT` | `test` | `production` |
| `MERCADOPAGO_ACCESS_TOKEN` | Token `TEST-` | Token real `APP_USR-` |
| `MERCADOPAGO_WEBHOOK_SECRET` | Segredo de teste do webhook | Segredo de webhook próprio de Production |
| `PUBLIC_BASE_URL` | Origem HTTPS pública do ambiente | Domínio HTTPS definitivo |
| `CRON_SECRET` | Segredo independente para chamadas manuais de Preview | Segredo Production separado |

O runtime exige o token, o segredo HMAC e uma origem HTTPS pública para habilitar pagamentos. Production só aceita `MERCADOPAGO_ENVIRONMENT=production` e token `APP_USR-`; ambientes locais/Preview só aceitam `test` e token `TEST-`. Não inclua valores reais em arquivos versionados ou logs.

`PORT`, `HOST` e `NODE_ENV` são opções locais. `SHIPPING_API_TOKEN` e `SHIPPING_PROVIDER` são opcionais e não habilitam integração externa. `TEST_DATABASE_URL` e `TEST_DATABASE_DISPOSABLE` são exclusivos da suite PostgreSQL opt-in.

## Banco e migrations

O runtime usa PostgreSQL e verifica migrations `001`–`006`. A migration local `006_payment_recovery_and_rate_limits` adiciona metadados de tentativa/reconciliação PIX, o estado `dead_letter` e buckets de rate limit. Ela ainda não foi aplicada em nenhum banco nesta execução; valide-a primeiro em banco descartável/Preview autorizado. Algumas migrations anteriores contêm schema PagBank e permanecem versionadas por compatibilidade histórica. Não as reescreva para remover nomes, não converta valores PagBank de pedidos existentes e não remova tabelas/colunas antigas: isso pode alterar a origem ou a leitura de registros históricos.

O comando `npm run db:migrate` apenas lista arquivos. `npm run db:migrate -- --apply` conecta e altera o schema; não o execute em Production nem como parte deste roteiro. Para uma futura validação:

1. Crie um banco/branch de Preview separado e confirme endpoint e nome no painel do provedor.
2. Configure `DATABASE_URL` somente no processo autorizado, sem imprimi-la.
3. Confira a identidade do banco com uma consulta somente-leitura antes de qualquer operação de schema.
4. Revise as migrations e obtenha autorização específica antes de aplicar qualquer uma, mesmo em Preview.
5. Configure backup e procedimento de restauração para o banco isolado.

O teste `npm run test:postgres` é opt-in e exige `TEST_DATABASE_URL` e `TEST_DATABASE_DISPOSABLE=I_CONFIRM_THIS_DATABASE_IS_DISPOSABLE`. A guarda rejeita nomes/hosts indicativos de Production e exige uma base identificada como teste, integração, Preview ou staging. O teste não aplica migrations e remove apenas seus próprios pedidos, itens, produtos e eventos. Não conecte esse teste a Neon Production.

## Checklist Preview

Após aprovação do responsável pelo ambiente:

1. Confirmar que o projeto Vercel aponta para o repositório e branch esperados e usa Node.js 22.x.
2. Criar banco PostgreSQL exclusivo de Preview; confirmar endpoint e database antes de configurar a URL.
3. Configurar somente credenciais Mercado Pago de teste, segredo de webhook, `PUBLIC_BASE_URL` HTTPS e `CRON_SECRET` do Preview.
4. Revisar schema e migrations existentes; não aplicar automaticamente.
5. Executar `npm test` e `npm run build`.
6. Validar o checkout PIX em Preview: pagamento pendente, QR Code, código copia e cola e correspondência entre pedido, valor e moeda.
7. Enviar somente notificações de teste assinadas pelo Mercado Pago e confirmar que a fila consulta o estado real do pagamento antes de atualizar o pedido.
8. Reenviar notificações para confirmar idempotência; verificar estados aprovado, rejeitado e expirado e o efeito único no estoque.
9. Validar o endpoint de cron manualmente e com segredo apropriado. A Vercel agenda Cron contra o deployment Production, não no Preview.
10. Conferir logs sem expor tokens, segredos, CPF/CNPJ ou outros dados pessoais.

O cron `*/5 * * * *` exige Vercel Pro ou Enterprise; no Hobby, a frequência mínima é diária. Confirme o plano no painel antes do deploy. Não use um agendador externo para contornar os limites do plano.

## Recuperação de pagamentos e webhooks

Cada novo pedido PIX persiste antes da chamada ao provedor uma chave idempotente por pedido, a expiração estável, o status da tentativa e um HMAC do payload. O CPF/CNPJ e o payload completo não são persistidos. Uma nova tentativa com a mesma chave e conteúdo reconstrói o mesmo payload; conteúdo divergente é recusado. Antes de criar, o runtime procura pagamentos pela `external_reference` exata e valida ID, referência, moeda, valor e tipo PIX.

O cron reconcilia até três pedidos novos sem estado terminal por execução. Ele procura cobranças existentes, consulta pagamentos já vinculados e só libera estoque para cobrança não vinculada depois de expiração, duas tentativas de reconciliação e uma margem de 15 minutos sem resultado do provedor. Erros de consulta adiam a ação; a atualização e liberação do estoque são transacionais/idempotentes. Pedidos anteriores à migration 006 permanecem com `payment_creation_status=not_started` e são excluídos da reconciliação automática, preservando registros históricos e de teste.

Webhooks com 404, ordem local temporariamente ausente ou falha transitória recebem até seis tentativas com backoff exponencial (1, 2, 4, 8, 16 segundos; máximo de 60 segundos). Ao esgotar o limite, o job vai para `dead_letter`; inconsistências permanentes de valor/referência ficam `ignored`. A transição para dead-letter emite log de erro para alertas do provedor de logs. Não existe redrive automático de dead-letter: a equipe deve investigar o pagamento no painel autorizado e só reprocessar por procedimento operacional aprovado. Webhooks duplicados continuam deduplicados pela chave do pagamento.

As rotas públicas de checkout, status/retorno de pagamento, cupom e cotação de frete usam limites distribuídos por IP pseudonimizado com HMAC e janela persistida em PostgreSQL: checkout 8/15 min; status, retorno, cupom e frete 30/min por rota. Contadores são removidos após 24 horas pelo cron. Falha no banco do limitador falha fechada pela resposta genérica de erro da API.

## Recuperação do Neon

A disponibilidade e o período de retenção do histórico/PITR do projeto precisam ser confirmados no painel Neon; não foram verificáveis sem acesso à conta. A documentação Neon descreve o **History window** e o Instant Restore: [Restore data from a branch](https://neon.com/docs/postgres/backup-restore/branch-restore).

Procedimento futuro, com autorização do responsável:

1. No Neon Console, confirme o projeto, branch Production, histórico disponível e timestamp necessário; registre a janela de recuperação antes de qualquer deploy.
2. Use Time Travel Assist em modo somente-leitura para confirmar o timestamp/LSN. Prefira recuperar em branch isolada e validar integridade nela; não execute Instant Restore na branch Production durante a investigação.
3. O Instant Restore reescreve todo o schema e os dados da branch-alvo e interrompe conexões temporariamente; a cópia automática pré-restore não torna a operação não destrutiva. Compare os dados e planeje qualquer troca de endpoint com aprovação.
4. Congele escritas somente mediante autorização e planeje a troca do endpoint/`DATABASE_URL`.
5. Teste o app com a branch restaurada em ambiente isolado, confirme backup/PITR e obtenha aprovação antes de qualquer alteração do endpoint Production.
6. Se o ponto necessário estiver fora da janela, interrompa e acione o suporte Neon; não presuma que exista backup exportado independente.

## Histórico PagBank

Pedidos que já contenham o provedor ou rótulo PagBank permanecem sem alteração. A aplicação não migra esses valores, não envia novas requisições ao PagBank e não aceita webhook antigo. A consulta de estado desses pedidos é somente leitura do estado já armazenado. Os nomes de tabelas e colunas das migrations antigas também são preservados como histórico de schema.

## Production

Não habilite Production até validar o fluxo em ambiente isolado, confirmar configuração de webhook e cron, monitoramento/retries, backups, inventário, política de estornos, acesso administrativo e URLs de banco. `DATABASE_URL` Production deve ser confirmado pelo responsável diretamente no painel do provedor. Aplicar a migration 006 em Preview e depois Production exige aprovação específica e janela de backup; não execute rollback em Production. Nenhuma operação Production é executada por este roteiro.

O helper `.admin-bootstrap-once.mjs` permanece fora do runtime. Ele verifica endpoint, projeto e branch Production via API Neon e exige a confirmação textual `CREATE_ADMIN_ON_CONFIRMED_NEON_PRODUCTION` antes da transação, além de solicitar a senha duas vezes sem exibi-la. Requer `DATABASE_URL`, `NEON_API_KEY`, `NEON_PROJECT_ID` e `NEON_PRODUCTION_BRANCH_ID` no processo; os três `NEON_*` são exclusivos dessa verificação manual e não devem ser cadastrados como variáveis Vercel. Não o execute como parte da validação ou do build.
