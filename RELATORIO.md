# Relatório técnico — preparação Vercel

## Situação

Implementação técnica para deploy **Preview**, sem publicação ou ativação de pagamentos reais. O frontend permanece Vite; as rotas HTTP existentes agora podem ser servidas por Vercel Functions Node.js sem Edge Runtime. O servidor Node local continua sendo o entrypoint de desenvolvimento.

## Arquitetura e mudanças

- Criado `api/[...path].mjs` como adaptador Node para todas as rotas `/api/*`; `/api` não cai no fallback SPA.
- Criadas Functions dedicadas para Cron Mercado Pago e PagBank, com lotes limitados, autenticação por segredo e workers sem timers no ambiente serverless.
- Reutilizado pool PostgreSQL por instância, com máximo de uma conexão, transações e queries de locking existentes preservadas.
- Sessões administrativas passaram de memória para `admin_sessions` no PostgreSQL; o cookie continua HttpOnly/SameSite, com Secure em produção/Vercel, expiração deslizante de oito horas e invalidação no logout.
- Rate limit de login passou para `admin_login_attempts`: oito falhas por IP hash durante janela de quinze minutos, compartilhadas entre instâncias. Criação do primeiro admin permanece protegida por inserção atômica no banco.
- O webhook PagBank recebe o corpo bruto sem parser automático, verifica bytes exatos e mantém o limite de 1 MiB.
- Preservados PagBank Sandbox, reconciliação/idempotência/estoque e Mercado Pago legado (HMAC, fila durável, consultas). Sem alteração para credenciais de produção.
- Atualizado `README.md`, este relatório, `.env.example`, configuração Vercel e script de testes.

## Arquivos criados

- `api/[...path].mjs`
- `api/cron/mercadopago.mjs`
- `api/cron/pagbank.mjs`
- `server/vercel-runtime.mjs`
- `server/db/migrations/005_serverless_admin_auth.up.sql`
- `server/db/migrations/005_serverless_admin_auth.down.sql`
- `server/serverless.test.mjs`
- `vercel.json`

## Arquivos modificados

- `server/server.mjs`
- `server/postgres-pool.mjs`
- `server/postgres-store.mjs`
- `server/postgres-migrations.mjs`
- `server/postgres-migration.test.mjs`
- `server/webhook-queue.mjs`
- `server/webhook-queue.test.mjs`
- `server/pagbank-reconciliation.mjs`
- `server/pagbank-reconciliation.test.mjs`
- `package.json`
- `.env.example`
- `README.md`
- `RELATORIO.md`

O `.gitignore` aparece alterado no worktree do alvo antes desta implementação; sua alteração foi preservada e não foi editada durante o trabalho.

## Migration

`005_serverless_admin_auth` adiciona tabelas/índices para sessões administrativas e rate limit persistente. O arquivo `down` remove somente essas estruturas e é recusado pelo runner quando há dados de aplicação. **Não foi executada.**

## Variáveis necessárias

Configure no escopo correto, nunca em `VITE_*`:

- `DATABASE_URL`: URL pooled PostgreSQL Neon isolada por ambiente.
- `PUBLIC_BASE_URL`: origem HTTPS do ambiente.
- `PAGBANK_ENVIRONMENT=sandbox`, `PAGBANK_ACCESS_TOKEN` de Sandbox e `PAGBANK_REQUEST_ENCRYPTION_KEY` Base64 de 32 bytes.
- `MERCADOPAGO_ENVIRONMENT=test`, `MERCADOPAGO_ACCESS_TOKEN` `TEST-*` e `MERCADOPAGO_WEBHOOK_SECRET` de teste para pedidos legados.
- `CRON_SECRET`: segredo forte compartilhado com as Cron Functions.
- `PORT` e `NODE_ENV` apenas para execução local; `SHIPPING_API_TOKEN` e `SHIPPING_PROVIDER` continuam opcionais para a cotação atual.

Consulte `.env.example` e `README.md` para detalhes e separação Development/Preview/Production.

## Rotas migradas

`GET /api/store`, `GET /api/orders/:id/payment`, `POST /api/webhooks/pagbank`, `POST /api/webhooks/mercadopago`, `GET /api/payments/return`, `GET /api/admin/session`, `POST /api/admin/setup`, `POST /api/admin/login`, `POST /api/admin/logout`, `GET /api/admin/data`, `POST /api/admin/products`, `PATCH /api/admin/orders/:id`, `POST /api/shipping/quote`, `POST /api/coupons/validate` e `POST /api/orders`.

## Cron Functions

- `GET /api/cron/mercadopago`, a cada minuto, até 3 jobs por chamada.
- `GET /api/cron/pagbank`, a cada cinco minutos, até 3 pedidos por chamada.

Ambas validam Bearer `CRON_SECRET`; leases e recuperação de jobs usam PostgreSQL. Os workers locais mantêm timers apenas no servidor de desenvolvimento.

A Vercel agenda Cron Jobs contra o deployment Production. Em Preview os endpoints podem ser testados por chamadas autorizadas, mas não há invocação automática pelo scheduler. Habilitar agendamento real exige deployment Production e revisão separada.

## Testes e build

- `npm test`: **aprovado — 54 testes, 0 falhas**.
- `npm run build`: **aprovado — `tsc --noEmit` e build Vite concluídos**, saída em `dist/`.
- Sessões entre instâncias e logout: aprovado em teste com store compartilhado.
- Setup administrativo simultâneo: aprovado, exatamente uma criação vence no teste.
- Rate limit: aprovado, bloqueia após oito tentativas.
- PagBank: aprovado teste HTTP com assinatura calculada sobre bytes brutos e rejeição de corpo acima de 1 MiB.
- Cron: aprovadas autenticação e cotas de lote; recuperação do Mercado Pago após restart e retry PagBank têm testes unitários.
- Mercado Pago HMAC, idempotência de webhooks, reserva/transação de estoque e migrations: testes existentes passaram.
- Não houve conexão com Neon real, aplicação de migration, pagamentos, envio de webhooks nem deploy.
- A verificação real de concorrência contra a última unidade no PostgreSQL, suite individual de todas as rotas contra banco e fluxo end-to-end contra Preview Neon/Vercel dependem de ambiente isolado externo; não são declarados aprovados por testes com mocks.

## Pendências Vercel

1. Importar o branch `vercel-preparation` e configurar o preset/build/output descritos em `vercel.json`.
2. Preencher variáveis Preview no painel, com credenciais Sandbox/Teste e `CRON_SECRET`.
3. Confirmar limites de duração e frequência de Cron no plano da conta.
4. Verificar endpoints, cookies seguros e logs em Preview; a Vercel executará os schedules apenas no deployment Production.

## Pendências Neon

1. Criar uma base Neon separada para Preview, habilitar TLS e configurar a URL pooled como `DATABASE_URL`.
2. Revisar/aplicar manualmente as migrations `001`–`005` nessa base isolada; nenhuma foi aplicada aqui.
3. Importar catálogo somente após revisão e autorização explícita; definir backup e procedimento de restauração.

## Produção

Pagamentos de produção continuam bloqueados. Não habilitar tokens PagBank ou Mercado Pago reais; uma futura ativação exige revisão separada, credenciais e endpoints próprios de produção, plano de webhooks/monitoramento, conciliação, suporte e aprovação explícita.

## Integridade e execução externa

- O branch indicado é `vercel-preparation`, no checkpoint `a72f73dc6f9b4bf0f27984495e64dcee30747a2b`.
- Os arquivos SQLite/backups no projeto-alvo não foram apagados nem migrados.
- Nenhum deploy, domínio, conexão com Neon, pagamento real ou webhook real foi executado.
- **Nota operacional:** por erro, os comandos iniciais de baseline foram disparados no diretório padrão `natal`; `npm run build` foi executado nessa pasta e reescreveu o `dist/` existente. Nenhum arquivo-fonte ou banco SQLite foi editado ali, mas não é possível confirmar que o conteúdo anterior de `dist/` era idêntico. O trabalho posterior e todas as alterações de código ocorreram em `natal-vercel-preparation`; nenhum arquivo da pasta original foi restaurado ou removido.
