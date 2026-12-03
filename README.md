# Casa de Natal

Loja virtual em português para a Casa de Natal, com catálogo, carrinho, checkout Pix, consulta de CEP, frete promocional, cupom `NATAL2026` e painel administrativo. O runtime usa PostgreSQL; os SQLite e importadores são mantidos apenas para histórico e migração explícita.

## Arquitetura

- **Frontend:** Vite gera arquivos estáticos em `dist/`, publicados pela Vercel.
- **API:** `api/[...path].mjs` recebe `/api/*` numa Vercel Function Node.js. As rotas e regras existentes permanecem em `server/server.mjs`; não há Edge Runtime.
- **Desenvolvimento local:** `npm run dev` continua iniciando a API Node em `127.0.0.1:3001` e Vite em `127.0.0.1:8080`.
- **Banco:** PostgreSQL via `DATABASE_URL`, preferencialmente URL pooled do Neon. O pool é reutilizado por instância e limitado a uma conexão por instância.
- **Jobs:** Cron Functions acionam lotes curtos; leases e filas ficam no PostgreSQL. Os workers com temporizador continuam disponíveis somente no servidor local.
- **SPA:** o fallback serve `index.html`; `/api/*` é tratado pela Function catch-all e mantém respostas JSON, inclusive 404.

O build não conecta ao banco e não executa migrations. O runtime verifica a versão de schema necessária e falha claramente se o PostgreSQL não estiver preparado; não existe fallback SQLite.

## Desenvolvimento

1. Use Node.js 22.x.
2. Execute `npm ci`.
3. Copie `.env.example` para `.env` e preencha as configurações locais com credenciais de teste e um banco de desenvolvimento isolado.
4. Aplique migrations apenas após conferir a URL de desenvolvimento e confirmar backup: `npm run db:migrate -- --apply`.
5. Execute `npm run dev` e abra `http://127.0.0.1:8080`.
6. No rodapé, acesse **Acesso administrativo** e configure a conta inicial com uma senha de pelo menos 12 caracteres.

`npm run db:migrate` sem `--apply` apenas lista as migrations. Os comandos de importação SQLite também exigem execução explícita; não são usados pelo servidor em runtime.

## Ambientes

- **Development:** `.env` local e banco próprio de desenvolvimento. PagBank Sandbox e Mercado Pago de teste.
- **Preview:** variáveis próprias no escopo Preview da Vercel, banco Neon isolado e credenciais Sandbox/Teste separadas das de desenvolvimento. Configure `PUBLIC_BASE_URL` com a URL HTTPS estável do Preview.
- **Production:** o código não habilita PagBank de produção nem pagamentos novos do Mercado Pago. Não configure credenciais de produção nem promova este projeto para vendas reais sem revisão, autorização e plano operacional.

Não use os mesmos bancos entre Development, Preview e Production. Nunca publique `.env`, coloque segredos em variáveis `VITE_*` ou use credenciais reais em arquivos versionados.

## Variáveis de ambiente

Configure no servidor (ou localmente em `.env`); não há segredos no frontend:

| Variável | Obrigatória | Finalidade |
|---|---|---|
| `DATABASE_URL` | Sim | URL PostgreSQL do banco do ambiente; para Neon, prefira a URL pooled e TLS. |
| `PUBLIC_BASE_URL` | Sim para pagamentos/webhooks | Origem HTTPS pública do site no ambiente. |
| `PAGBANK_ENVIRONMENT` | Sim para Pix novo | Deve ser exatamente `sandbox`; produção continua bloqueada. |
| `PAGBANK_ACCESS_TOKEN` | Sim para Pix novo | Token PagBank Sandbox. |
| `PAGBANK_REQUEST_ENCRYPTION_KEY` | Sim para Pix novo/reconciliação | Base64 que decodifica para 32 bytes. Preserve-a enquanto houver tentativas ou pedidos PagBank pendentes. |
| `MERCADOPAGO_ENVIRONMENT` | Para pedidos legados | Deve ser `test`; o módulo exige token `TEST-`. |
| `MERCADOPAGO_ACCESS_TOKEN` | Para pedidos legados | Token Mercado Pago de teste usado para consulta e reconciliação. |
| `MERCADOPAGO_WEBHOOK_SECRET` | Para webhook legado | Segredo HMAC de teste do Mercado Pago. |
| `CRON_SECRET` | Sim na Vercel | Segredo forte enviado como `Authorization: Bearer ...` para proteger as duas rotas Cron. |
| `PORT` | Não | Porta do servidor local (padrão `3001`). |
| `NODE_ENV` | Não | Usado localmente; cookies recebem `Secure` em `production`. A Vercel define seu ambiente de execução. |
| `SHIPPING_API_TOKEN`, `SHIPPING_PROVIDER` | Não | Mantidos para indicar configuração opcional de frete; a cotação atual continua promocional e grátis. |

`VERCEL`, `VERCEL_ENV` e `VERCEL_URL` são variáveis de plataforma, não devem ser copiadas para o `.env.example`. `DATABASE_URL` e as credenciais de pagamento nunca devem ter prefixo `VITE_`.

## PostgreSQL e migrations

As migrations SQL versionadas ficam em `server/db/migrations/`, todas com arquivos `up` e `down`. A migration `005_serverless_admin_auth` cria sessões administrativas persistentes e o estado de tentativas/bloqueio de login. Ela é necessária junto às migrations `001`–`004`.

Não aplique migrations durante build, deploy ou inicialização da Function. Antes do Preview:

1. Crie um banco Neon exclusivo para Preview e configure a URL pooled.
2. Revise as migrations e aplique-as manualmente ao banco vazio/isolado usando `npm run db:migrate -- --apply`.
3. Importe catálogo/dados apenas por processo separado, revisado e explicitamente autorizado. A implementação não conecta nem migra bancos automaticamente.
4. Configure backups e confirme que o runtime exige `005_serverless_admin_auth`.

As transações PostgreSQL, bloqueios `FOR UPDATE` e `SKIP LOCKED`, reservas de estoque, idempotência e recuperação de pedidos permanecem no store existente. A reserva é feita na mesma transação que grava pedido/itens e só é liberada após estado terminal confirmado. Nenhuma migration foi aplicada como parte deste trabalho.

## API preservada

`api/[...path].mjs` encaminha as rotas abaixo para a aplicação existente, preservando métodos, validações e formatos JSON:

| Método | Rota |
|---|---|
| `GET` | `/api/store` |
| `GET` | `/api/orders/:id/payment` |
| `POST` | `/api/webhooks/pagbank` |
| `POST` | `/api/webhooks/mercadopago` |
| `GET` | `/api/payments/return` |
| `GET` | `/api/admin/session` |
| `POST` | `/api/admin/setup` |
| `POST` | `/api/admin/login` |
| `POST` | `/api/admin/logout` |
| `GET` | `/api/admin/data` |
| `POST` | `/api/admin/products` |
| `PATCH` | `/api/admin/orders/:id` |
| `POST` | `/api/shipping/quote` |
| `POST` | `/api/coupons/validate` |
| `POST` | `/api/orders` |

As Functions desativam body parsing automático. O webhook PagBank verifica a assinatura sobre os bytes originais do corpo, com limite de 1 MiB. Mercado Pago legado continua com HMAC, fila durável e consulta autenticada ao provedor. Endpoints Cron adicionais:

- `GET /api/cron/mercadopago`: consome um job Mercado Pago por execução.
- `GET /api/cron/pagbank`: reconcilia um pedido PagBank por execução.

Ambos exigem `CRON_SECRET`; leases persistidos são renovados durante o trabalho e usam um contador de geração para impedir que uma execução antiga sobrescreva uma nova. Cada chamada Cron trabalha em um job, reduzindo o risco de exceder a duração da Function. As Functions têm `maxDuration: 60` segundos; a [documentação atual da Vercel](https://vercel.com/docs/functions/limitations) indica limite de 300 segundos no plano Hobby com Fluid Compute. As frequências configuradas (um minuto para Mercado Pago e cinco minutos para PagBank) exigem Pro ou Enterprise: no Hobby, Cron só aceita execução diária, com precisão horária. Como não foi confirmado qual plano será usado, a preparação para Preview não pode ser aprovada até confirmar compatibilidade; reduzir para diário comprometeria a reconciliação de pagamentos. Consulte os [limites de Cron por plano](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing).

O checkout usa chamadas PagBank limitadas a oito segundos cada e persiste pedido, reserva, payload cifrado e chave idempotente antes da chamada externa. Interrupções deixam a tentativa recuperável pela reconciliação; a confirmação da cobrança e a liberação do estoque dependem do estado consultado ao provedor. A duração máxima da Function e os limites de execução do plano/projeto continuam sendo verificados no Preview.

Após cada lote Cron, a aplicação tenta remover no máximo 100 sessões já expiradas e 100 registros de rate limit cuja janela e bloqueio terminaram. A limpeza usa `SKIP LOCKED` e não toca sessões válidas nem tentativas dentro da janela ativa.

A Vercel invoca os Cron Jobs na URL do deployment **Production**, não no Preview. No Preview, as Functions podem ser chamadas manualmente com o segredo para validar comportamento; o agendamento automático só passa a rodar quando houver deployment Production e Cron habilitado. Como pagamentos reais permanecem desativados, não use essa promoção apenas para validar credenciais de teste: faça a validação isolada antes de habilitar qualquer operação comercial.

## Pagamentos e estoque

Novos pedidos usam Pix PagBank exclusivamente em Sandbox, com QR Code, código copia-e-cola, consulta de status, validação de autenticidade do webhook e payload de retry cifrado. O webhook não aprova pagamento sozinho: o servidor consulta a API e valida pedido, moeda e valor. Reservas só são liberadas quando um estado terminal é confirmado pelo PagBank.

Mercado Pago permanece para consultar e reconciliar pedidos antigos. As credenciais permanecem limitadas ao ambiente de teste; sua rota de webhook valida HMAC e enfileira o trabalho sem depender de execução em background após a resposta HTTP.

As cotas de inventário e validação de preço seguem transacionais no PostgreSQL. Não foi feita conexão com Neon nem processamento de pagamento real durante a preparação.

## Verificação local

- `npm test`: testes unitários de PagBank, Mercado Pago legado, store/migrations e adaptador serverless.
- `npm run test:postgres`: testes opt-in contra PostgreSQL descartável; exige `TEST_DATABASE_URL` e confirmação `TEST_DATABASE_DISPOSABLE`, não aplica migrations e remove somente os dados que cria.
- `npm run build`: TypeScript e bundle estático Vite em `dist/`.
- `npm start`: inicia o servidor local e workers com suporte a timers.
- `npm run db:migrate`: lista migrations sem aplicar.
- `npm run db:migrate -- --apply`: aplicação manual e explícita das migrations.

Os testes que dependem de PostgreSQL real devem ser executados contra um banco de Preview isolado, nunca contra dados reais.

O checklist de painel Vercel, variáveis por ambiente, guardas para PostgreSQL isolado e roteiros manuais dos provedores está em [docs/preview-validation.md](./docs/preview-validation.md). Esses roteiros não foram executados nesta preparação.

## Deploy Preview na Vercel

1. Importe o repositório e selecione o branch `vercel-preparation`.
2. Mantenha preset Vite, `npm ci`, `npm run build` e diretório de saída `dist` (já definidos em `vercel.json`).
3. Cadastre as variáveis no escopo Preview: `DATABASE_URL` pooled do Neon isolado, `PUBLIC_BASE_URL`, `CRON_SECRET`, credenciais de teste Mercado Pago e variáveis PagBank Sandbox.
4. Aplique manualmente as migrations no Neon Preview antes do primeiro uso da API. Não use dados de produção.
5. Gere Preview e verifique loja, rotas, setup/login administrativo e Cron. A criação do admin é o primeiro passo de setup; proteja a URL do Preview.
6. Valide as Cron Functions em Preview por chamada autorizada. O agendamento definido em `vercel.json` é executado pela Vercel na URL Production; não há execução agendada automática para deployments Preview.

Este repositório não foi publicado nem conectado a uma conta Vercel/Neon neste trabalho.
