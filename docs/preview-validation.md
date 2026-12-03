# Validação controlada do Preview

Este roteiro prepara a validação, mas não executa deploy, migrations, chamadas a provedores, webhooks ou operações em banco. Use exclusivamente um deployment Preview, banco descartável isolado e credenciais Sandbox/Teste. Não reutilize dados, segredos ou tokens entre Development, Preview e Production.

## Variáveis por ambiente

Configure segredos somente no ambiente do processo local ou no painel Vercel. Não os coloque em arquivos versionados, no frontend ou em variáveis `VITE_*`.

| Variável | Development | Preview | Production |
|---|---|---|---|
| `DATABASE_URL` | PostgreSQL local/de desenvolvimento isolado | Neon exclusivo de teste/Preview, URL pooled e TLS | Não configurar antes da aprovação de produção |
| `PUBLIC_BASE_URL` | URL HTTPS de túnel de teste quando necessária | URL HTTPS exata do deployment Preview | Domínio final somente após aprovação |
| `CRON_SECRET` | Segredo local separado, opcional sem Cron | Segredo próprio do Preview | Segredo distinto; não ativar Cron operacional antes da aprovação |
| `PAGBANK_ENVIRONMENT` | `sandbox` | `sandbox` | O runtime de cobrança PagBank não aceita ambiente de produção |
| `PAGBANK_ACCESS_TOKEN` | Token Sandbox | Token Sandbox dedicado ao Preview | Não copiar token Sandbox; pagamentos de produção continuam bloqueados |
| `PAGBANK_REQUEST_ENCRYPTION_KEY` | Chave local Base64 de 32 bytes | Chave própria do Preview, preservada enquanto existirem pedidos pendentes | Nunca compartilhar com outros ambientes |
| `MERCADOPAGO_ENVIRONMENT` | `test` | `test` | O módulo exige ambiente e token de teste |
| `MERCADOPAGO_ACCESS_TOKEN` | Token `TEST-` | Token `TEST-` próprio do Preview | Não usar token de produção |
| `MERCADOPAGO_WEBHOOK_SECRET` | Segredo de teste | Segredo de teste dedicado | Não usar segredo de produção |
| `SHIPPING_API_TOKEN`, `SHIPPING_PROVIDER` | Opcionais; cotação atual promocional | Opcionais; integração real de frete não está ativada | Não são necessários para a cotação atual |

`PORT` e `NODE_ENV` são opções locais. A Vercel fornece as variáveis próprias do deployment. `TEST_DATABASE_URL` e `TEST_DATABASE_DISPOSABLE` são exclusivas do comando opt-in de teste PostgreSQL, não da aplicação. `.env.example` contém apenas valores ilustrativos; substitua-os localmente e nunca versione `.env`.

## Testes PostgreSQL opt-in

O comando `npm run test:postgres` fica fora de `npm test` e só deve ser usado com:

- `TEST_DATABASE_URL`: URL de um banco descartável dedicado a testes. O nome do host ou do banco precisa indicar `test`, `testing`, `integration`, `preview` ou `staging`; destinos identificados como `prod`, `production`, `live` ou `primary` são recusados.
- `TEST_DATABASE_DISPOSABLE=I_CONFIRM_THIS_DATABASE_IS_DISPOSABLE`: confirmação explícita, no ambiente do processo, de que o destino é isolado e pode receber/remover dados de teste.

O teste verifica o nome real do banco e exige que a migration `005_serverless_admin_auth` já esteja aplicada. Ele não executa migrations nem limpa tabelas inteiras: cria identificadores únicos e remove somente os pedidos, itens, produtos e eventos que criou. Sem as variáveis, o cenário PostgreSQL é ignorado e os testes locais da guarda continuam executando. Mocks e este teste opt-in não comprovam integração com Neon ou provedores sem uma execução isolada real.

## Checklist de configuração Vercel

O proprietário deve executar manualmente, após revisar este roteiro:

1. Confirmar no painel que a conta/projeto está no plano Pro ou Enterprise. Os Cron de um e cinco minutos não são compatíveis com Hobby.
2. Importar o repositório correto e selecionar a branch `vercel-preparation`; confirmar que o projeto Vercel aponta para o repositório/worktree esperado.
3. Confirmar Node.js 22.x no painel do projeto e manter `engines.node` em `22.x`, conforme a [lista de versões Node suportadas](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions). Não definir `runtime: "nodejs22.x"` no `vercel.json`; o runtime é Node nativo da Function.
4. Em **Settings → Functions**, conferir [Fluid Compute](https://vercel.com/docs/fluid-compute) para o projeto. Ele está habilitado por padrão em projetos novos, mas projetos existentes devem ser verificados no painel; não há propriedade conflitante no `vercel.json`.
5. Configurar somente no escopo **Preview** as variáveis de banco, URL pública, cron e provedores de teste listadas acima.
6. Criar/selecionar um Neon isolado de Preview, confirmar host e nome, aplicar migrations manualmente após revisão e usar a URL pooled/TLS. O código de build/inicialização não aplica migrations.
7. Configurar credenciais PagBank Sandbox e Mercado Pago Teste próprias para Preview. Verificar no painel do provedor que os ambientes selecionados são Sandbox/Teste.
8. Gerar um `CRON_SECRET` exclusivo para Preview e mantê-lo somente no painel; nunca registrá-lo em logs, URL ou repositório.
9. Conferir os endpoints `/api/cron/mercadopago` (a cada minuto) e `/api/cron/pagbank` (a cada cinco minutos), seus métodos `GET` e autenticação. Os Cron da Vercel são acionados no deployment Production, não automaticamente no Preview; a validação de Preview deve ser uma chamada manual autorizada e controlada.
10. Configurar domínio e `PUBLIC_BASE_URL` do Preview somente quando apropriado; confirmar que Production continua sem credenciais de pagamento reais e sem tráfego comercial.

O `vercel.json` limita cada Function a 60 segundos, abaixo dos limites atuais de Function documentados para Hobby e Pro com Fluid Compute. O plano, a configuração de Fluid Compute e limites finais devem ser confirmados no painel antes do Preview. Não aumentar `maxDuration` para contornar lentidão: cada execução Cron consome no máximo um item e as chamadas PagBank têm timeout local. Cron de alta frequência exige Pro/Enterprise mesmo se a Function tiver duração suficiente; consulte [limites de Cron por plano](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing).

## PagBank Sandbox: roteiro manual futuro

Executar somente em Preview, com token Sandbox e pedido/dados de teste:

1. Criar um pedido de teste pelo checkout e confirmar que pedido e reserva foram persistidos antes da tentativa de cobrança.
2. Conferir a resposta do checkout e consultar a cobrança pela rota de pagamento do pedido.
3. No painel Sandbox, configurar o webhook para `/api/webhooks/pagbank` no domínio Preview. Enviar/gerar uma notificação Sandbox e conferir que o servidor consulta o pedido no provedor, valida valor/moeda e valida a autenticidade sobre o corpo bruto.
4. Reenviar a mesma notificação e confirmar idempotência, sem duplicar efeitos nem liberar estoque.
5. Simular notificação ausente e executar uma chamada autenticada, controlada, ao Cron PagBank; conferir recuperação do status via reconciliação.
6. Confirmar no painel administrativo o estado final do pedido, do pagamento e do estoque, incluindo um cenário recusado/expirado.

Variáveis necessárias: `PAGBANK_ENVIRONMENT=sandbox`, `PAGBANK_ACCESS_TOKEN`, `PAGBANK_REQUEST_ENCRYPTION_KEY`, `PUBLIC_BASE_URL` HTTPS, `DATABASE_URL` de Preview, e `CRON_SECRET` para a chamada Cron. O segredo de autenticação do webhook PagBank deriva do token usado pelo servidor; não configure token Production.

## Mercado Pago Teste: roteiro manual futuro

Executar somente com credenciais de teste e pedido legado de teste:

1. Criar um pagamento de teste pelo fluxo disponível para o pedido selecionado e consultar o pagamento.
2. No painel de teste do provedor, configurar `/api/webhooks/mercadopago` no domínio Preview e validar assinatura HMAC.
3. Reenviar o mesmo evento; verificar que a fila mantém um único trabalho e que os efeitos não se repetem.
4. Entregar um evento atrasado com estado anterior após aprovação e confirmar que o pagamento não regride nem o estoque é liberado.
5. Simular webhook ausente e validar recuperação pelo Cron Mercado Pago autenticado; confirmar o estado operacional do pedido.

Variáveis necessárias: `MERCADOPAGO_ENVIRONMENT=test`, `MERCADOPAGO_ACCESS_TOKEN` com prefixo `TEST-`, `MERCADOPAGO_WEBHOOK_SECRET`, `PUBLIC_BASE_URL` HTTPS, `DATABASE_URL` isolada, e `CRON_SECRET`. Não registrar webhooks nem chamar API durante a preparação local.

## Pendências antes de produção

- Validar com Neon isolado o schema, transações, concorrência, leases, rollback e limpeza.
- Executar ambos os roteiros com tráfego controlado e credenciais Sandbox/Teste dedicadas.
- Confirmar plano, duração, Fluid Compute, Cron, observabilidade, alertas, backups e recuperação no painel.
- Fazer revisão operacional e de segurança dos webhooks, domínio, cookies e variáveis.
- Planejar autorização, mudança de credenciais e aprovação específica antes de qualquer pagamento real. Os testes locais e mocks não aprovam integração nem produção.
