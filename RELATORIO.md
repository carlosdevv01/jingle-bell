# Relatório de refatoração de pagamentos

## Estado

A integração ativa de pagamentos é exclusivamente Mercado Pago PIX. O checkout cria pagamentos diretos PIX com chave idempotente por pedido, apresenta QR Code e código copia e cola, e o webhook autenticado consulta o pagamento na API antes de atualizar o pedido. A fila persistente e o cron Mercado Pago cuidam de retries.

Pagamentos aprovados mantêm a reserva de estoque. Pagamentos rejeitados, cancelados ou expirados confirmados liberam o estoque uma única vez. Cartão, boleto, saldo e o provedor PagBank não são oferecidos para novos pagamentos.

## Histórico preservado

Valores antigos de provedor e descrições PagBank não são regravados nem convertidos. Pedidos históricos são somente-leitura para a integração ativa; o webhook e a consulta de API Mercado Pago não alteram pedidos PagBank. Os arquivos de migrations e colunas/tabelas antigas permanecem para manter compatibilidade de schema e dados existentes. Nenhuma migration foi aplicada.

## Configuração atual

- `MERCADOPAGO_ENVIRONMENT`: `test` em Development/Preview ou `production` somente em Production.
- `MERCADOPAGO_ACCESS_TOKEN`: token de teste `TEST-` ou token real `APP_USR-` conforme o ambiente.
- `MERCADOPAGO_WEBHOOK_SECRET`: segredo HMAC configurado no Mercado Pago.
- `PUBLIC_BASE_URL`: origem HTTPS pública usada no webhook.
- `DATABASE_URL`: banco PostgreSQL isolado do ambiente.
- `CRON_SECRET`: segredo do endpoint de processamento/retry da fila.

Consulte `.env.example`, `README.md` e `docs/preview-validation.md`. Não foram lidos ou alterados `.env`, `.env.local` ou `DATABASE_URL`.

## Limites desta execução

Não houve deploy, commit, push, alteração do Neon Production, aplicação de migrations, pagamento real, webhook real ou execução do helper `.admin-bootstrap-once.mjs`. Nesta validação, houve apenas uma consulta de metadados em transação PostgreSQL `READ ONLY`, encerrada com `ROLLBACK`; nenhuma linha de negócio foi lida ou alterada. O helper administrativo foi preservado e não executado.

## Arquivos e superfícies alterados

Não foi necessário renomear arquivos para Mercado Pago: os módulos ativos `server/mercadopago.mjs`, seus testes e as rotas Mercado Pago já existiam. Foram removidos os módulos operacionais redundantes:

- `api/cron/pagbank.mjs`
- `server/pagbank.mjs` e `server/pagbank.test.mjs`
- `server/pagbank-state.mjs`
- `server/pagbank-reconciliation.mjs` e `server/pagbank-reconciliation.test.mjs`
- `server/pagbank-request-crypto.mjs`

O runtime e o armazenamento agora aceitam somente Mercado Pago PIX para novos pagamentos; a aplicação e validação de estados protege pedidos históricos e libera estoque idempotentemente em rejeições/expirações confirmadas. Checkout, webhook, consulta e cron ativos usam Mercado Pago. O cron PagBank foi removido de `vercel.json`; permanece somente `/api/cron/mercadopago`. A UI diferencia registros PagBank históricos de pagamentos PIX novos.

As funções ativas incluem `prepareMercadoPagoPixRequest`, `createMercadoPagoPixPayment`, `fetchMercadoPagoPayment`, `getMercadoPagoPixDetails`, `verifyMercadoPagoWebhook`, `getOrderPaymentProvider`, `applyProviderPayment`, `saveMercadoPagoPayment` e `applyMercadoPagoPayment`. As rotas ativas são `POST /api/orders`, `GET /api/orders/:id/payment`, `POST /api/webhooks/mercadopago` e `GET /api/cron/mercadopago`; foi removido o cron PagBank e o webhook PagBank não é mais registrado.

Foram atualizados os testes de Mercado Pago, webhook, pedidos/estoque, armazenamento PostgreSQL e execução serverless; `server/payment-state.test.mjs` cobre transições PIX e a proteção de registros históricos. `package.json` executa essa cobertura. `package-lock.json` não precisou de alteração: a dependência já era `mercadopago` 3.6.2.

## Referências históricas preservadas

A busca global por `pagbank`, `PagBank` e `PAGBANK` não encontrou integração ativa remanescente. Ocorrências que continuam no projeto são necessárias para não falsificar ou apagar histórico:

- `server/db/migrations/002_payment_provider_and_import_tracking.up.sql`, `server/db/migrations/003_runtime_postgres_webhooks.up.sql` e `server/db/migrations/003_runtime_postgres_webhooks.down.sql`: schema e compatibilidade de banco já existente.
- `server/db/migrations/004_pagbank_reconciliation.up.sql` e `server/db/migrations/004_pagbank_reconciliation.down.sql`: migrations históricas mantidas versionadas, sem aplicação ou alteração de dados.
- `server/postgres-migrations.mjs`, `server/postgres-migration.test.mjs`, `server/postgres-store.mjs` e `server/postgres-store.test.mjs`: compatibilidade e testes de armazenamento/migrations existentes.
- `server/sqlite-import-plan.mjs`: reconhece a origem dos registros antigos importados, sem convertê-los para Mercado Pago.
- `server/payment-state.mjs`, `server/payment-state.test.mjs` e `server/server.mjs`: classifica e protege pedidos antigos contra atualização pelo provedor novo.
- `src/main.ts`: rótulo histórico na interface; não oferece PagBank como opção de pagamento.
- `README.md`, `docs/preview-validation.md` e este relatório: explicam a compatibilidade histórica.

## Validação local

- `npm test`: aprovado — 58 testes, 58 aprovados, 0 falhas. Inclui testes de PIX, webhook autenticado, idempotência, pedidos e estoque.
- `npm run build`: aprovado — `tsc --noEmit` e build Vite concluídos.
- `git diff --check`, verificações de sintaxe JavaScript e leitura dos JSON de configuração: aprovados.
- `npm run test:postgres` foi executado; o teste de integração foi ignorado porque não há banco descartável confirmado. A conexão separada para comparar schema foi somente-leitura.

## Pendências para produção

Configurar no ambiente de deployment as variáveis acima com credenciais reais e segredos próprios, validar webhook e cron em Preview com Mercado Pago de teste e, antes de qualquer ativação Production, revisar as migrations existentes por um procedimento separado e explicitamente autorizado. Esta execução não fez deploy nem teste com credenciais ou pagamentos reais.

## Auditoria final para Production

### Ambiente

Removidas de `.env` somente as variáveis obsoletas e sem referências no código ativo:

- `PAGBANK_ACCESS_TOKEN`
- `PAGBANK_ENVIRONMENT`
- `PAGBANK_REQUEST_ENCRYPTION_KEY`

`DATABASE_URL`, `PUBLIC_BASE_URL` e as demais variáveis locais foram preservadas; valores não foram exibidos. `.env.example` já refletia a configuração atual e não contém variáveis PagBank.

### Build Vercel

O conteúdo gerado anterior em `.vercel/output` foi removido após confirmação e reconstruído com `npx vercel build --yes`. `.vercel/project.json` foi preservado; não houve deploy. Os artefatos antigos incluíam `functions/api/cron/pagbank.func`, cópias antigas de módulos `server/pagbank*.mjs` nos bundles das funções e `static/assets/index-RWyvU632.js`; os demais manifests, diagnósticos e arquivos de build também foram regenerados.

O build Vercel terminou com `Build completed successfully` e target Preview. O resultado contém apenas as funções `api/[...path].func` e `api/cron/mercadopago.func`; não existe caminho ou função Cron nomeado PagBank. A única agenda em `vercel.json` é `/api/cron/mercadopago` a cada cinco minutos.

### Classificação das referências restantes

- **Integração ativa:** nenhuma referência operacional ao provedor PagBank; os módulos, chamadas, webhook e cron ativos são Mercado Pago PIX.
- **Documentação:** as referências em `README.md`, `docs/preview-validation.md` e neste relatório explicam explicitamente a preservação histórica; não foi encontrada instrução desatualizada para configurar ou usar PagBank.
- **Histórico e migrations:** referências em migrations 002–004, código de migração e testes descrevem schema ou dados legados e foram mantidas sem alterações.
- **Compatibilidade de pedidos antigos:** `server/payment-state.mjs`, `server/server.mjs`, `server/postgres-store.mjs`, `server/sqlite-import-plan.mjs` e `src/main.ts` identificam, consultam somente o estado salvo ou protegem pedidos históricos sem chamar PagBank nem convertê-los.
- **Busca no build novo:** não há artefatos com nome PagBank nem Cron PagBank. A busca textual ainda encontra termos históricos dentro dos bundles de `payment-state.mjs`, `postgres-store.mjs`, `server.mjs` e da interface, para preservar/identificar pedidos antigos; não representam uma integração ativa.

### Validação final

- `npm test`: 58 testes aprovados, 0 falhas.
- `npm run build`: aprovado (`tsc --noEmit` e Vite).
- `npx vercel build --yes`: aprovado, target Preview; não houve deploy.
- `git diff --check`: aprovado.
- O teste de integração PostgreSQL foi ignorado por falta de banco descartável; migrations não foram executadas. O schema foi consultado somente em transação `READ ONLY` com `ROLLBACK`; nenhuma linha de negócio foi lida ou alterada. O helper administrativo não foi executado.

Antes de Production, ainda é necessário configurar e validar credenciais e segredo de webhook reais nos ambientes apropriados, testar webhook/cron em Preview e executar qualquer etapa de migração somente com autorização explícita e revisão própria.

## Auditoria de preparação para deploy — 03/12/2026

### A. Resultado geral

**NÃO PRONTO PARA DEPLOY PRODUCTION.** A instalação, testes e builds locais passaram e o schema requerido foi confirmado em consulta somente-leitura. A configuração remota Vercel não pôde ser consultada; as variáveis de Production e o plano contratado permanecem não verificados. Os dois domínios consultados respondem HTTPS com 404, portanto a aplicação não está servida. Nenhuma configuração remota foi alterada.

### B. Correções e arquivos

Nesta auditoria:

- `.admin-bootstrap-once.mjs`: adicionado um prompt explícito com a frase `CREATE_ADMIN_ON_CONFIRMED_NEON_PRODUCTION` antes de abrir a transação. O helper já verificava endpoint, database, identidade da branch via API Neon, senha oculta e repetida, hash scrypt, bloqueio contra duplicidade e rollback transacional. Não foi executado.
- `README.md` e `docs/preview-validation.md`: documentados os requisitos do helper, sua confirmação e os nomes das variáveis de verificação manual.
- `.vercel/output`: removido e recriado após autorização explícita; o helper preserva `.vercel/project.json`. Os artefatos descartáveis antigos incluíam função Cron PagBank, bundles `server/pagbank*.mjs`, asset estático antigo e metadados/diagnósticos. Os arquivos-fonte e outras alterações locais foram preservados.
- `RELATORIO.md`: atualizado com esta auditoria e resultados.

As três variáveis PagBank obsoletas já haviam sido removidas de `.env` na etapa anterior, após confirmar que não eram usadas; nesta auditoria confirmei que `PAGBANK_ACCESS_TOKEN`, `PAGBANK_ENVIRONMENT` e `PAGBANK_REQUEST_ENCRYPTION_KEY` continuam ausentes. `.env` preserva `DATABASE_URL` e as demais configurações; nenhum valor foi exibido. `.env.example` contém a configuração atual e não tinha nomes `PAGBANK_*`; `package-lock.json` permaneceu compatível e não foi alterado.

Arquivos tracked modificados no worktree: `.env.example`, `.gitignore`, `README.md`, `RELATORIO.md`, `docs/preview-validation.md`, `package.json`, `server/mercadopago.mjs`, `server/mercadopago.test.mjs`, `server/payment-state.mjs`, `server/postgres-integration.test.mjs`, `server/postgres-pool.mjs`, `server/postgres-store.mjs`, `server/postgres-store.test.mjs`, `server/server.mjs`, `server/serverless.test.mjs`, `src/main.ts` e `vercel.json`. Arquivos removidos: `api/cron/pagbank.mjs`, `server/pagbank.mjs`, `server/pagbank.test.mjs`, `server/pagbank-state.mjs`, `server/pagbank-reconciliation.mjs`, `server/pagbank-reconciliation.test.mjs` e `server/pagbank-request-crypto.mjs`. Não rastreados preservados: `.admin-bootstrap-once.mjs`, `server/payment-state.test.mjs` e `server/postgres-pool.test.mjs`.

### C. Testes e builds

- `npm ci`: concluído; 55 pacotes instalados, 0 vulnerabilidades reportadas.
- `npm test`: 58 aprovados, 0 falhas; cobre Mercado Pago PIX, HMAC/webhook, fila, estado/idempotência, estoque, autenticação/admin, migrations simuladas e API serverless.
- `npm run build`: aprovado (`tsc --noEmit` e Vite).
- `npx vercel build --yes`: aprovado como build local target Preview; não é deploy.
- `npm run db:migrate`: executado sem `--apply`, somente dry-run/listagem das migrations 001–005; nenhuma conexão foi aberta.
- `git diff --check`: aprovado.
- `node --check .admin-bootstrap-once.mjs` e módulos críticos: aprovados; helper não executado.
- Testes PostgreSQL opt-in não executados: não havia `TEST_DATABASE_URL` isolada disponível. Não conectei ao Neon Production.

O output Vercel final contém somente `api/[...path].func` e `api/cron/mercadopago.func`, ambas em `nodejs22.x` e limite de 60 s. Não há artefato com nome PagBank nem função Cron PagBank. A busca textual do bundle encontra apenas compatibilidade de pedidos antigos e rótulos explicativos.

### D. Vercel e variáveis

O projeto está vinculado ao repositório `carlosdevv01/jingle-bell`, framework Vite, `npm ci`, `npm run build`, saída `dist`; o branch Production configurado é `vercel-preparation`, igual ao branch local e ao `origin/HEAD`. `package.json` e `package-lock.json` requerem Node `22.x`. A configuração remota do projeto ainda informa `26.x`, embora o Vercel build tenha seguido `22.x` e gerado funções `nodejs22.x`. A divergência requer ajuste autorizado nas configurações do projeto.

Inventário remoto, somente nomes/escopos: Production contém `DATABASE_URL` (valor oculto); não foram encontradas as variáveis Mercado Pago, `PUBLIC_BASE_URL` ou `CRON_SECRET`. Preview e Development não têm variáveis cadastradas. Não foi possível confirmar o conteúdo, endpoint ou branch associados ao segredo Production `DATABASE_URL`.

Cadastrar, sem substituir a variável Production existente:

- **Production:** `MERCADOPAGO_ENVIRONMENT=production`, `MERCADOPAGO_ACCESS_TOKEN` de Production, `MERCADOPAGO_WEBHOOK_SECRET`, `PUBLIC_BASE_URL` HTTPS definitivo e `CRON_SECRET` independente.
- **Preview:** `DATABASE_URL` de banco/branch isolado, `MERCADOPAGO_ENVIRONMENT=test`, token `TEST-`, segredo de webhook de teste, `PUBLIC_BASE_URL` HTTPS do Preview e `CRON_SECRET` próprio do Preview.
- **Development no Vercel, se utilizado:** banco isolado e as mesmas configurações de teste, nunca as credenciais ou banco Production.

Os valores não foram consultados nem expostos. O código exige origem HTTPS válida sem caminho, token de teste fora de Production e token `APP_USR-` em Production. O helper de bootstrap, fora do runtime, requer ainda `NEON_API_KEY`, `NEON_PROJECT_ID` e `NEON_PRODUCTION_BRANCH_ID` no processo manual; não configurar esses três nomes como variáveis Vercel.

### E. Mercado Pago PIX

O código e os testes confirmam checkout exclusivamente PIX, chave idempotente por pedido, QR Code e código copia e cola, conferência de pedido/valor/moeda/método, consulta autenticada à API antes da confirmação, assinatura HMAC, fila persistente, lease/retry, transições idempotentes e liberação única do estoque em rejeição/cancelamento/expiração confirmados. O cron único é `/api/cron/mercadopago`, agendado a cada cinco minutos e protegido por `CRON_SECRET`. Pedidos históricos PagBank são isolados/sem chamadas ao provedor antigo; cartão, boleto e saldo não são aceitos. Nenhum pagamento ou webhook real foi enviado.

### F. Neon PostgreSQL

O runtime usa `pg`, valida URLs PostgreSQL, exige TLS com certificado verificado para hosts Neon, e requer migrations 001–005 e catálogo não vazio. As migrations disponíveis estão ordenadas; incluem tabelas/índices/constraints para pedidos, estoque, fila de webhooks e sessões/admin. As migrations `down` podem remover tabelas ou colunas; em particular 001 remove tabelas do aplicativo, 004 remove colunas de reconciliação legadas, e 005 remove sessões/tentativas administrativas. Não execute rollback em Production.

O schema foi consultado em transação somente-leitura encerrada com `ROLLBACK`: as cinco migrations requeridas estão aplicadas e as colunas de runtime verificadas estão presentes. Não foi consultado o conteúdo da tabela administrativa nem alterada qualquer migration ou dado. A conta existente informada pelo responsável não foi acessada nem modificada; não execute `.admin-bootstrap-once.mjs`.

## Atualização da auditoria — 2026-12-03

- **CORRIGIDO** — `.env.example` agora contém somente placeholders vazios para segredos e banco. O HEAD versionado não continha valores para as variáveis sensíveis verificadas; os valores que estavam no template de trabalho local foram removidos.
- **BLOQUEADOR** — Os valores removidos do template de trabalho devem ser revogados/rotacionados pelos respectivos provedores antes de Production. Esta auditoria não fez nenhuma alteração externa nem reutilizou tais valores.
- **CORRIGIDO** — Import de `getMercadoPagoConfigIssue` na API e teste regressivo para `GET /api/store`.
- **CORRIGIDO** — CSP aplicada às respostas da aplicação e à configuração de headers Vercel; o script `.admin-bootstrap-once.mjs` está ignorado pelo Git, preservado e não executado.
- **CORRIGIDO** — Conexões Neon normalizam `sslmode=verify-full` e mantêm validação do certificado TLS.
- **VALIDADO** — `npm ci`; `npm test` (58/58); `npm run typecheck`; `npm run build`; sintaxe de 26 arquivos `.mjs`; `git diff --check`; `npm audit` sem vulnerabilidades.
- **VALIDADO** — Banco esperado `neondb`: migrations `001`–`005` presentes e nenhuma coluna de runtime esperada ausente, em transação `READ ONLY` com `ROLLBACK`. Não foram consultados registros administrativos ou dados de pedidos/clientes/produtos.
- **BLOQUEADOR** — `https://casadenatal.site` e `https://www.casadenatal.site` retornam HTTP 404. Vercel CLI não está disponível; projeto remoto, domínio associado, versão Node remota, variáveis Production e plano não foram verificados.
- **PENDENTE** — Confirmar `CRON_SECRET`, `DATABASE_URL`, variáveis Mercado Pago e `PUBLIC_BASE_URL` no ambiente Production pelo painel, sem exibir valores nem copiar segredos para Preview. O Cron de cinco minutos exige Vercel Pro ou Enterprise; plano contratado desconhecido.
- **PENDENTE** — Não há rate limiting persistente para criação pública de pedidos/pagamentos; definir limite e aplicar no edge/plataforma ou com desenho de armazenamento e migration aprovados. Registros concluídos/ignorados da fila também não têm política de retenção; não foram excluídos.
- **PENDENTE** — `npm run test:postgres` terminou com a integração ignorada por falta de banco descartável confirmado. Nenhum deploy, commit, push, migration, pagamento real ou alteração externa foi realizado.

### G. Domínio

`casadenatal.site` está registrado na conta Vercel e usa nameservers Vercel; DNS resolve para endereços Vercel. Porém, `vercel domains verify` informa que o domínio não está anexado a nenhum projeto. A consulta de domínios do projeto lista apenas o hostname padrão `natal-alpha-three.vercel.app`. A certificação aparece como não verificada e requisições HTTPS locais falharam no handshake. Não alterei domínio, DNS ou certificado. O domínio precisa ser anexado ao projeto correto e o certificado/HTTPS validado antes de definir `PUBLIC_BASE_URL` final.

### H. Git e preservação

- Branch atual: `vercel-preparation`; igual ao branch Production informado pela Vercel.
- HEAD sincronizado com `origin/vercel-preparation` e `origin/HEAD`; 0 commits à frente/atrás.
- Alterações locais não commitadas e arquivos removidos permanecem no worktree. Não houve commit ou push.
- Estado inclui alterações pré-existentes em `.env.example`, `.gitignore`, `README.md`, `RELATORIO.md`, `docs/preview-validation.md`, `package.json`, `vercel.json`, `src/main.ts` e módulos/testes em `server/`; remoções dos módulos PagBank listados neste documento; arquivos não rastreados `.admin-bootstrap-once.mjs`, `server/payment-state.test.mjs` e `server/postgres-pool.test.mjs`.
- `.env` e `.env.local` não são listados como alterações rastreadas; `.vercel/output` é gerado/ignorado. `.vercel/project.json` foi preservado. `DATABASE_PATH` está presente no `.env` local, mas não é lido pelo runtime atual; foi preservado por não ser uma das três linhas PagBank autorizadas para remoção.

Sugestão de mensagem de commit, para quando autorizada: `Prepare Casa de Natal for Mercado Pago PIX production`.

### I. Próximas ações necessárias

1. Ajustar a versão Node remota do projeto Vercel para 22.x.
2. Cadastrar os segredos e URLs nos escopos Production e Preview indicados, preservando `DATABASE_URL` Production; usar Preview com banco Neon isolado e credenciais Mercado Pago de teste.
3. Anexar `casadenatal.site` ao projeto Vercel correto e confirmar certificado HTTPS antes de fixar `PUBLIC_BASE_URL`.
4. Autorizar uma auditoria de schema somente leitura em endpoint confirmado como Production, ou fornecer uma branch/banco de teste isolado para validar migrations e schema sem tocar Production.
5. Confirmar o procedimento de bootstrap/admin. O helper corrigido exige confirmação explícita, mas permanece não executado.
6. Após essas etapas, autorizar separadamente qualquer teste de Preview/deploy, migration, commit ou push. Nenhuma dessas ações foi realizada aqui.

## Atualização complementar da auditoria — 2026-12-03

Esta atualização registra alterações locais feitas após o relatório anterior. Ela não substitui nem valida novamente as observações remotas anteriores.

- **IMPLEMENTADO LOCALMENTE** — Tentativas PIX agora têm chave idempotente por pedido, expiração estável, status/contador e fingerprint HMAC persistidos antes da chamada. O payload integral e CPF/CNPJ não são gravados. Repetições com conteúdo divergente são recusadas.
- **IMPLEMENTADO LOCALMENTE** — Antes de criar/repetir cobrança, o runtime procura por `external_reference` exata e valida referência, ID, BRL, valor e tipo PIX. O cron também recupera cobranças já criadas sem `provider_payment_id`, consulta cobranças pendentes vinculadas e só libera estoque de cobrança não vinculada depois de expiração, tentativas confirmadas e margem de segurança, com atualização transacional/idempotente.
- **IMPLEMENTADO LOCALMENTE** — Pedidos anteriores à migration 006 recebem `payment_creation_status=not_started` e ficam fora da reconciliação automática. Nenhum pedido identificado como teste foi consultado ou alterado; nenhuma conexão Production foi aberta nesta execução.
- **IMPLEMENTADO LOCALMENTE** — Webhooks 404 e ordem local temporariamente ausente são retentados; a fila tem seis tentativas com backoff e estado `dead_letter`. Inconsistências permanentes permanecem `ignored`; dead-letter gera log de erro para integração com alertas. Duplicatas não criam jobs/conferências duplicadas.
- **WEBHOOK 404** — A causa de código é confirmada: qualquer HTTP 404 era tratado como permanente e movido a `ignored`, sem distinguir propagação temporária da API. Uma notificação duplicada podia reabrir um job `ignored` sem zerar `attempts`, explicando como a contagem podia chegar a três. Não consultamos o evento/pagamento real nem reprocessamos a linha identificada; portanto o motivo específico do 404 do provedor permanece desconhecido e a linha existente foi preservada.
- **IMPLEMENTADO LOCALMENTE** — CPF/CNPJ numéricos passam por validação de dígitos verificadores. Checkout/status/retorno/cupom/frete têm rate limits persistidos por IP pseudonimizado; os limites são 8 checkouts/15 minutos e 30 consultas por minuto para as outras rotas protegidas. O cron remove buckets após 24 horas.
- **COMPATIBILIDADE** — Pedidos PagBank mantêm leitura local do histórico e são ignorados pela reconciliação Mercado Pago. Não há integração PagBank nova nem fluxo automático de estorno/chargeback; futura ocorrência deve ser confirmada no portal PagBank e tratada mediante procedimento administrativo autorizado.
- **MIGRATION PENDENTE** — Criada localmente `006_payment_recovery_and_rate_limits`; runtime exige `001`–`006`. Nenhuma migration foi aplicada. Aplicação em Preview/Production exige revisão, banco isolado e autorização específica.
- **VERCEL** — `package.json` define Node `22.x`; `vercel.json` mantém `npm ci`, `npm run build`, `dist`, Cron `*/5 * * * *` e headers HSTS com `includeSubDomains`. Região não está definida no arquivo e Root Directory/vínculo Git não são verificáveis localmente. CLI ausente e `.vercel/project.json` não localizado. A existência das seis variáveis Production foi informada pelo responsável como já confirmada; valores não foram consultados nem alterados.
- **DOMÍNIO/404** — Conforme o relatório anterior, ambos os hosts deram 404 e o domínio raiz não estava anexado ao projeto Vercel; essa é a causa mais provável do 404 observado, mas não foi revalidada agora. Associação, certificado, HTTPS e causa final dependem de leitura no painel autenticado.
- **NEON/PITR** — A documentação Neon confirma que Instant Restore/PITR depende do History Window configurado e sobrescreve os dados/schema da branch-alvo. A janela, o plano e a disponibilidade de backup do projeto não foram verificados; não houve restauração. O roteiro está em `docs/preview-validation.md`.
- **SEGURANÇA RESIDUAL** — Retenção de pedidos/dados pessoais e retenção dos logs da plataforma continuam sem política confirmada; dead-letter exige alerta operacional configurado no provedor de logs; rate limit por IP não impede abuso distribuído. O checkout aceita CNPJ numérico, não alfanumérico.
- **VALIDAÇÃO LOCAL** — `npm test`: 77/77 aprovados; `npm run build`: TypeScript e Vite aprovados; `git diff --check`: aprovado. A suíte PostgreSQL opt-in não foi executada por não haver confirmação de banco descartável.
- **AÇÕES EXTERNAS** — Nenhum registro de Production foi consultado/alterado; nenhuma variável foi exibida/alterada; sem migration, pagamento real, deploy, commit, push ou bootstrap administrativo.
