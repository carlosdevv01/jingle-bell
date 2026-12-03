# Relatório de preparação do Deploy Production — Casa de Natal

**Data da auditoria:** 2026-12-03 | **Branch:** `vercel-preparation` | **Projeto Vercel:** `natal` | **Domínio desejado:** `casadenatal.site`

## Resumo executivo

**Resultado: BLOQUEADO para deploy Production.** O build, tipos e testes locais passaram; o schema do banco esperado foi confirmado em transação PostgreSQL somente-leitura e rollback. A rota pública da aplicação responde 404 nos dois domínios testados. Configuração Vercel remota e plano não foram acessados, portanto a presença de `CRON_SECRET` e das demais variáveis de Production permanece não verificada. Não houve deploy, push, commit, alteração de DNS, migration ou transação de pagamento.

Os bloqueios principais são: aplicação/domínio respondendo 404; plano Vercel e variáveis remotas não verificados; e ausência de reconciliação independente de pedidos pendentes sem webhook. A agenda de cinco minutos exige Pro ou Enterprise; não foi possível confirmar o plano contratado.

## 1. O que foi verificado

- **CONCLUÍDO** — Branch atual `vercel-preparation`; `HEAD` local e `origin/vercel-preparation` estavam no mesmo commit (`c6a8f7e`). A branch existe no GitHub.
- **CONCLUÍDO** — Alterações locais preexistentes foram preservadas; não houve `reset`, `clean`, descarte, commit ou push.
- **CONCLUÍDO** — `package.json`, `vercel.json`, handlers serverless, migrations, fluxo Mercado Pago, fila de webhooks, integração PostgreSQL e testes relacionados.
- **CONCLUÍDO** — Consulta somente-leitura de identidade do banco, migrations de runtime e colunas obrigatórias em transação `READ ONLY`, encerrada com `ROLLBACK`; nenhuma contagem de registros ou credencial foi consultada.
- **CONCLUÍDO** — DNS, resposta HTTP e tentativa de conexão HTTPS para o domínio raiz e `www`.
- **BLOQUEADO** — Vercel CLI não está instalado. O painel compartilhado está na tela de login; nenhuma autenticação foi tentada. Configurações remotas, Git integration, ambientes e domínio não puderam ser consultados.
- **PENDENTE** — Identidade da branch Neon como branch Production não foi confirmada pela API Neon; o nome da branch não é exposto pelas consultas SQL executadas.

## 2. O que foi corrigido

- **CORRIGIDO** — `.env.example` continha valores sensíveis em vez de placeholders; o template foi substituído por nomes de variáveis e valores vazios. O script `.admin-bootstrap-once.mjs` foi adicionado ao `.gitignore` e não foi executado.
- **BLOQUEADOR** — Os valores que foram removidos do template de trabalho devem ser considerados expostos: revogar/rotacionar no provedor as credenciais pertinentes antes de Production. Nenhuma rotação ou alteração externa foi feita.
- **CORRIGIDO** — `/api/store` chamava `getMercadoPagoConfigIssue` sem importá-lo; o import foi incluído e um teste regressivo cobre a rota.
- **CORRIGIDO** — Política CSP adicionada às respostas da aplicação e aos headers Vercel, permitindo apenas as origens necessárias à UI e ao ViaCEP.
- **VALIDADO** — Configuração local especifica Node `22.x`, build `npm run build`, saída `dist`, funções de 60 s e Cron Mercado Pago.
- **CONCLUÍDO** — Este relatório foi criado para registrar os resultados e bloqueios.
- **PENDENTE** — A configuração Node.js do projeto Vercel deve ser alinhada para `22.x` no painel. O cache local ignorado `.vercel/project.json` indica `26.x`, enquanto `package.json` define `engines.node` como `22.x`. A documentação da Vercel informa que `engines.node` substitui a versão selecionada nas configurações do projeto; portanto, o runtime de deploy esperado pelo código é 22.x, mas a configuração remota ainda não foi conferida/alinhada.
- **BLOQUEADO** — Não foi possível fazer correções nas configurações remotas sem sessão Vercel autenticada.

## 3. Arquivos modificados

- **CONCLUÍDO** — Criado nesta auditoria: `RELATORIO-DEPLOY-PRODUCTION.md`.
- **CONCLUÍDO** — Os seguintes arquivos já estavam modificados, removidos ou não rastreados antes do início da auditoria; foram preservados e não foram editados por esta auditoria:

  - Modificados: `.env.example`, `.gitignore`, `README.md`, `RELATORIO.md`, `docs/preview-validation.md`, `package.json`, `server/mercadopago.mjs`, `server/mercadopago.test.mjs`, `server/payment-state.mjs`, `server/postgres-integration.test.mjs`, `server/postgres-pool.mjs`, `server/postgres-store.mjs`, `server/postgres-store.test.mjs`, `server/server.mjs`, `server/serverless.test.mjs`, `src/main.ts`, `vercel.json`.
  - Removidos localmente: `api/cron/pagbank.mjs`, `server/pagbank-reconciliation.mjs`, `server/pagbank-reconciliation.test.mjs`, `server/pagbank-request-crypto.mjs`, `server/pagbank-state.mjs`, `server/pagbank.mjs`, `server/pagbank.test.mjs`.
  - Não rastreados preexistentes: `.admin-bootstrap-once.mjs`, `server/payment-state.test.mjs`, `server/postgres-pool.test.mjs`.

- **PENDENTE** — Essas alterações preexistentes continuam sem commit e sem push. As migrations históricas PagBank continuam presentes no diretório de migrations.

## 4. Resultado dos testes e validações

- **CONCLUÍDO** — `npm ci`: concluído; 55 pacotes instalados.
- **CONCLUÍDO** — `npm test`: **58 testes passaram, 0 falharam**.
- **CONCLUÍDO** — `npm run build`: TypeScript (`tsc --noEmit`) e build Vite concluídos.
- **CONCLUÍDO** — `npm run typecheck`: aprovado.
- **CONCLUÍDO** — `node --check`: 26 arquivos `.mjs` verificados, sem erros de sintaxe.
- **CONCLUÍDO** — `git diff --check`: sem erros de whitespace.
- **CONCLUÍDO** — `npm audit`: nenhuma vulnerabilidade reportada (0 low/moderate/high/critical).
- **CONCLUÍDO** — A configuração de testes serverless/cron é coberta pela suíte unitária.
- **BLOQUEADO** — `npx vercel build --yes` não foi executado porque a Vercel CLI não está instalada e não há sessão Vercel autenticada.
- **PENDENTE** — `npm run test:postgres` foi executado; a guarda passou e o teste de integração foi ignorado (1 skipped) porque não há `TEST_DATABASE_URL` nem confirmação de banco descartável. Nenhuma conexão de teste foi aberta.
- **BLOQUEADO** — Nenhum endpoint de Production foi chamado; não há deploy autorizado.

## 5. Estado da Vercel e integração GitHub

- **CONCLUÍDO** — O vínculo local/cache identifica o projeto `natal`; `vercel.json` especifica framework Vite, `installCommand: npm ci`, `buildCommand: npm run build`, `outputDirectory: dist`, funções `api/**/*.mjs` com `maxDuration: 60` e cron `/api/cron/mercadopago` em `*/5 * * * *`.
- **CONCLUÍDO** — O repositório está na branch oficial informada, `vercel-preparation`; o commit remoto observado corresponde ao `HEAD` local.
- **PENDENTE** — Não foi possível confirmar se o projeto remoto está conectado ao repositório `carlosdevv01/jingle-bell`, nem se Production Branch remota é `vercel-preparation`.
- **PENDENTE** — Configuração remota Node.js não consultada. O cache local mostra `26.x`; `package.json` fixa `22.x`, que deve prevalecer para o runtime de deploy conforme a documentação Vercel. Alinhar a opção do projeto para `22.x` no painel.
- **BLOQUEADO** — A cron expression a cada cinco minutos exige Vercel **Pro ou Enterprise**; Hobby permite no máximo uma execução diária. O plano do projeto não foi verificável; confirmar antes de publicar. Referência: [Cron Jobs — Usage & Pricing](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing).
- **PENDENTE** — A branch GitHub `vercel-preparation` está sem proteção de branch (`protected: false`) e não foram encontrados GitHub Actions recentes para ela. Isso não prova o estado da integração Vercel, que permanece não verificado.
- **BLOQUEADO** — O estado remoto de configurações, deploys, variáveis e domínios precisa ser conferido no painel/CLI autenticado antes de prosseguir.

## 6. Domínio e HTTPS

- **CONCLUÍDO** — Consulta DNS observou:
  - `casadenatal.site`: registros A `64.29.17.1` e `216.198.79.65`.
  - `www.casadenatal.site`: registros A `64.29.17.1` e `64.29.17.65`.
- **BLOQUEADO** — Requisições HTTPS `HEAD` retornaram `404` tanto para `casadenatal.site` quanto para `www.casadenatal.site`. HTTPS respondeu, mas a aplicação esperada não está servida; associação ao projeto e redirecionamento canônico seguem sem confirmação.
- **PENDENTE** — Associação dos domínios ao projeto `natal` não pôde ser confirmada. O alvo DNS correto deve ser obtido na configuração de Domains do próprio projeto; o CNAME de subdomínio pode ser específico do projeto. Não usar valores genéricos nem alterar DNS sem apresentar os valores atuais e os valores exatos recomendados pela Vercel e obter confirmação.
- **PENDENTE** — Não configurar `PUBLIC_BASE_URL=https://casadenatal.site` até a associação, HTTPS válido e redirecionamento canônico estarem verificados. O `PUBLIC_BASE_URL` local aponta para um túnel HTTPS temporário, não para o domínio Production.
- **CONCLUÍDO** — Nenhum registro DNS, nameserver ou domínio foi alterado.

## 7. Variáveis de ambiente

- **CORRIGIDO** — Valores sensíveis encontrados no template local foram removidos; os relatórios não os armazenam. Eles devem ser rotacionados antes de Production.
- **CONCLUÍDO** — No `.env` local existem `DATABASE_URL` e `PUBLIC_BASE_URL`; os nomes `CRON_SECRET`, `MERCADOPAGO_ENVIRONMENT`, `MERCADOPAGO_ACCESS_TOKEN` e `MERCADOPAGO_WEBHOOK_SECRET` não estão definidos nesse arquivo. `PUBLIC_BASE_URL` local é um túnel, não o domínio desejado.
- **BLOQUEADO** — Variáveis de Production, Preview e Development na Vercel não puderam ser listadas; não é possível afirmar que estejam ausentes ou corretas remotamente.
- **PENDENTE** — Confirmar/configurar em **Vercel → Project `natal` → Settings → Environment Variables**, sem reutilizar credenciais Production em Preview:
  - **Production:** `DATABASE_URL` da branch de banco Production confirmada; `MERCADOPAGO_ENVIRONMENT=production`; `MERCADOPAGO_ACCESS_TOKEN` real `APP_USR-…`; `MERCADOPAGO_WEBHOOK_SECRET` de Production; `PUBLIC_BASE_URL` com o domínio canônico somente após HTTPS válido; `CRON_SECRET` forte e exclusivo.
  - **Preview:** `DATABASE_URL` isolada, não Production; `MERCADOPAGO_ENVIRONMENT=test`; `MERCADOPAGO_ACCESS_TOKEN` de teste `TEST-…`; segredo webhook de teste; `PUBLIC_BASE_URL` HTTPS do Preview; `CRON_SECRET` exclusivo para Preview.
  - **Development:** banco isolado; `MERCADOPAGO_ENVIRONMENT=test`; token e segredo de teste; `PUBLIC_BASE_URL` HTTPS se o fluxo de webhook for exercitado; `CRON_SECRET` de Development.
- **AGUARDANDO AUTORIZAÇÃO** — O domínio e os valores de DNS ainda não estão prontos para configurar em `PUBLIC_BASE_URL` de Production.

## 8. Banco Neon

- **CONCLUÍDO** — Conexão PostgreSQL bem-sucedida e `transaction_read_only = on`; consultas encerradas com rollback.
- **VALIDADO** — A conexão foi executada como transação explicitamente somente-leitura; `current_database()` corresponde ao banco esperado `neondb` e `transaction_read_only` estava ativo. A transação foi encerrada com `ROLLBACK`.
- **VALIDADO** — `schema_migrations` contém as cinco versões requeridas (`001`–`005`) e não faltam colunas esperadas pelo runtime nas tabelas inspecionadas.
- **PENDENTE** — A branch/endpoint não foi confirmada pela API Neon; a consulta de schema não leu registros de administradores nem alterou dados.
- **PENDENTE** — A conta administrativa existente, informada pelo responsável, não foi acessada nem modificada. Não executar `.admin-bootstrap-once.mjs`.

## 9. Mercado Pago e PagBank

- **CONCLUÍDO** — Inspecionados criação de PIX, validação do valor/moeda/referência, QR Code e expiração, chave de idempotência baseada no pedido e validação HMAC do webhook com comparação em tempo constante.
- **CONCLUÍDO** — Webhooks válidos são enfileirados com proteção contra duplicidade, leases e retentativas; consulta do pagamento à API do Mercado Pago ocorre antes de aplicar estados recebidos por webhook/retorno/fila.
- **CONCLUÍDO** — O fluxo reserva estoque no checkout, libera em estados terminais elegíveis e protege contra liberação repetida; testes cobrem esses estados.
- **PENDENTE** — O cron atual processa até três itens da fila de webhooks por execução e faz limpeza de dados administrativos; ele **não varre independentemente pedidos pendentes** para detectar notificações que nunca chegaram. O comportamento e limite de uma reconciliação periódica de pedidos precisam ser definidos antes de considerar essa cobertura completa.
- **CONCLUÍDO** — O código operacional atual usa Mercado Pago; referências PagBank permanecem para compatibilidade/histórico e as migrations e tabelas históricas foram preservadas. Há um pedido PagBank no banco, intocado.
- **CONCLUÍDO** — Nenhuma cobrança real ou transação de pagamento foi criada.

## 10. Pendências e comandos para concluir

Antes do deploy, concluir nesta ordem:

1. **BLOQUEADO** — Autenticar a Vercel manualmente; conferir projeto/repositório/branch, alinhar Node `22.x`, inspecionar variáveis sem revelar valores e confirmar plano Pro/Enterprise para o cron de cinco minutos.
2. **PENDENTE** — No painel Domains, conferir a associação de `casadenatal.site` e `www.casadenatal.site`, certificado e redirecionamento. Apresentar os valores DNS atuais e os valores específicos recomendados pela Vercel e obter confirmação antes de qualquer alteração.
3. **PENDENTE** — Confirmar a branch Neon Production e configurar bancos/credenciais isolados por ambiente.
4. **PENDENTE** — Validar manualmente o acesso à conta administrativa já existente em ambiente autorizado; não executar o bootstrap.
5. **PENDENTE** — Decidir se a reconciliação de pedidos sem webhook é requisito para este lançamento.
6. **CONCLUÍDO** — Após as pendências e antes de solicitar autorização de deploy, os comandos locais de validação são:

   ```powershell
   npm ci
   npm test
   npm run build
   git diff --check
   ```

7. **AGUARDANDO AUTORIZAÇÃO** — Depois de autenticar e vincular o CLI ao projeto, a validação Vercel e a publicação Production devem ser executadas somente com autorização explícita:

   ```powershell
   npx vercel@latest env ls production
   npx vercel@latest env ls preview
   npx vercel@latest env ls development
   npx vercel@latest build --prod --yes
   npx vercel@latest deploy --prebuilt --prod --yes
   ```

   Os dois últimos comandos **não foram executados**. Não executar o deploy até resolver os bloqueios, revisar os resultados e receber autorização.

8. **VALIDADO** — O schema observado já contém as migrations requeridas. Não executar `npm run db:migrate` em Production nem executar `.admin-bootstrap-once.mjs`; a conta administrativa existente deve ser preservada.

## 11. Riscos residuais de segurança e operação

- **PENDENTE** — A API pública `POST /api/orders` não possui rate limit persistente por IP; definir política e implementá-la em recurso suportado pela plataforma ou por alteração de schema previamente revisada e autorizada.
- **BLOQUEADOR** — Rotacionar, conforme aplicável, as credenciais que estavam no template de trabalho (`MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET`, `CRON_SECRET`, `DATABASE_URL` e `NEON_API_KEY`). Não reutilizar valores antigos no Vercel Production; este relatório não armazena valores e nenhuma alteração externa foi feita.
- **PENDENTE** — Jobs de webhook com falhas recuperáveis podem ser tentados indefinidamente; definir limite/dead-letter e alertas sem perder notificações.
- **PENDENTE** — Registros `completed`/`ignored` da fila não têm política de retenção. Nenhum dado foi excluído; definir retenção antes de implementar limpeza.
- **PENDENTE** — O cron processa até três jobs por chamada, mas não reconcilia pedidos pendentes sem notificação recebida. Avaliar capacidade e estratégia de reconciliação em Preview.

## Atualização complementar — 2026-12-03

- Implementados localmente recuperação PIX por referência externa, chave/fingerprint persistidos antes da chamada, expiração estável e reconciliação periódica. O job cron exclui pedidos anteriores à migration 006 (`payment_creation_status=not_started`), preservando pedidos históricos e os pedidos de teste previamente identificados.
- Webhook 404 passa por retentativas (até seis, backoff exponencial); inconsistências ficam `ignored`, esgotamento fica `dead_letter` e emite log de erro. Duplicatas continuam idempotentes. A regra de expiração confirma ausência de cobrança após margem de 15 minutos e libera estoque sob transação/lock.
- A implementação anterior tornava qualquer HTTP 404 terminal; notificações repetidas podiam reabrir um job ignorado mantendo o contador de tentativas. Isso explica a possibilidade de três tentativas, mas o motivo específico do 404 do provedor não foi investigado em produção e nenhum job/pedido foi reprocessado.
- Adicionados dígitos verificadores de CPF/CNPJ e limites públicos distribuídos/persistidos: checkout 8/15 min; status, retorno, cupom e frete 30/min por rota. Rate-limit records expiram em 24 h; pedidos e logs não ganharam retenção automática.
- A migration local `006_payment_recovery_and_rate_limits` foi adicionada e é exigida pelo runtime. **Não foi executada**; requer Preview isolado, revisão e autorização antes de qualquer Production.
- Testes locais: **77/77 aprovados**; build TypeScript/Vite aprovado; `git diff --check` aprovado. Integração PostgreSQL opt-in não executada porque não há banco descartável confirmado.
- O arquivo `vercel.json` local mantém instalação `npm ci`, build `npm run build`, saída `dist`, cron `*/5 * * * *` e HSTS `includeSubDomains`. `package.json` declara Node `22.x`; Root Directory, região, vínculo do repositório, branch remota, domínio e certificado dependem do painel. O CLI não está instalado e o vínculo local `.vercel/project.json` não foi encontrado.
- O responsável informou que a existência das seis variáveis Production já foi confirmada; não foram reconsultadas nem seus valores lidos/alterados.
- O relatório anterior indicou `casadenatal.site` não anexado ao projeto, como causa provável do 404. A informação não foi revalidada nesta execução.
- A disponibilidade real de PITR/backup e a janela Neon dependem do plano/configuração da conta e não foram verificadas. O Instant Restore oficial sobrescreve a branch alvo; consulte o roteiro de recuperação em `docs/preview-validation.md`.
- Pedidos PagBank antigos permanecem consultáveis localmente e não são reconciliados pelo Mercado Pago. Estornos/chargebacks futuros exigem consulta oficial ao PagBank e tratamento administrativo aprovado; PagBank não foi reativado para novos pedidos.
- Nenhum banco Production foi conectado, nenhuma migration/configuração externa foi alterada e não houve pagamento real, deploy, commit, push ou bootstrap administrativo.

## Atualização da execução solicitada — 2026-12-03

Esta atualização registra as verificações feitas após a solicitação de deploy e substitui os estados anteriores quando houver divergência.

- **Banco — alvo confirmado parcialmente:** `.env` existe e `DATABASE_URL` está configurada. O destino conectado identifica o banco `neondb`, correspondente ao destino esperado; a senha/URL não foi exibida. Não foi possível confirmar uma janela PITR ou backup restaurável no painel/API Neon.
- **Banco — migration bloqueada:** consultas somente-leitura confirmaram `001_initial_schema` até `005_serverless_admin_auth` aplicadas e `006_payment_recovery_and_rate_limits` ausente. As tabelas `orders`, `mercadopago_webhooks` e o constraint de status esperado existem; os novos campos/índices/tabela da 006 ainda não existem. A checagem agregada não encontrou grupos duplicados de chaves de idempotência Mercado Pago; os estados atuais de webhook são compatíveis com o novo constraint. Nada foi escrito no banco.
- **Executor:** dry-run listou as migrations 001–006. `server/migrate-postgres.mjs` usa lock advisory de sessão, registra versões em `schema_migrations` e executa cada migration `up` em transação com rollback em erro. A migration 006 não foi executada porque a proteção PITR/backup não pôde ser confirmada.
- **Dependência de deploy:** o runtime exige a migration 006 antes de servir as APIs PostgreSQL. Publicar antes da migration pode deixar as APIs indisponíveis; por isso não houve push que pudesse disparar deploy automático.
- **Qualidade local:** `npm test` passou (77/77); `npm run build` passou (TypeScript e Vite); `git diff --check` passou. `npm run test:postgres` passou na guarda e ignorou o teste de integração (1 skipped), pois não existe banco descartável configurado.
- **Vercel:** o CLI não está instalado, não há vínculo local `.vercel` e o painel acessível está na tela de login. Projeto remoto `natal`, variáveis Production, plano, branch de produção, cron registrado, webhook e configuração de domínios permanecem não verificados. Nenhum deploy foi iniciado.
- **Domínios:** ambos os hosts públicos responderam HTTP 404; a verificação TLS do cliente passou. A aplicação publicada, as APIs e o webhook não foram validados como funcionais.
- **Git:** branch `vercel-preparation` e remoto `origin` confirmados; o `HEAD` local corresponde ao remoto no início desta execução. `.env` e arquivos locais de credenciais/bootstrap permanecem fora do staging. As alterações foram preparadas para commit local; não houve push, que permanece bloqueado enquanto a migration e o destino de deploy não estiverem seguros.
- **Credenciais:** a versão anterior do template de ambiente continha valores sensíveis; o template atual usa placeholders vazios, mas o histórico Git existente pode preservá-los. Rotacione as credenciais pertinentes antes de utilizá-las em Production; nenhum valor foi incluído neste relatório.
- **Proteções respeitadas:** não houve bootstrap administrativo, pagamento, alteração de pedido/cliente/admin, conciliação, cancelamento, estorno, liberação de estoque, rollback ou alteração de DNS.

**Estado após esta atualização:** a proteção PITR e a migration foram confirmadas/aplicadas; push e deploy continuam bloqueados pela ausência de `DATABASE_URL` na Vercel Production e por configurações remotas ainda não validadas.

## Atualização após verificação nos painéis — 2026-12-03

- **PITR confirmado:** a sessão autenticada do Neon mostrou o projeto `casa-de-natal`, a branch padrão `production` e histórico PITR de **6 horas**. A última guarda read-only confirmou que o host configurado corresponde ao endpoint Production esperado e que o banco ativo é `neondb`.
- **Migration 006 aplicada:** executado exatamente `node --env-file-if-exists=.env server/migrate-postgres.mjs --apply`. O executor retornou `006_payment_recovery_and_rate_limits` como concluída. A verificação posterior confirmou o registro em `schema_migrations`, as cinco colunas novas em `orders`, os três índices, a tabela `public_api_rate_limits` e o constraint de webhook com `dead_letter`. Nenhuma ordem ou dado de cliente/admin foi alterado; não houve rollback.
- **Vercel identificada:** projeto `natal` conectado a `carlosdevv01/jingle-bell`, com `vercel-preparation` como branch Production. O painel indica que não há deployment Production.
- **Domínios no projeto:** `casadenatal.site` está associado ao ambiente Production e `www.casadenatal.site` está associado como redirecionamento; ambos indicam ausência de deployment. Os pedidos HTTP observados responderam 404, com TLS válido.
- **Variáveis Production:** foram vistos os nomes `MERCADOPAGO_ENVIRONMENT`, `MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET`, `PUBLIC_BASE_URL` e `CRON_SECRET`; seus valores não foram revelados nem validados. `DATABASE_URL` está ausente. Embora tenha havido aprovação para adicioná-la a partir do `.env`, o formulário de inclusão não respondeu aos cliques e a variável não foi criada.
- **Deploy ainda bloqueado:** não foi possível confirmar os valores das variáveis, os comandos/runtime remotos nem o plano Vercel. O cron local está configurado para cada cinco minutos, mas o suporte do plano remoto não foi confirmado. A branch é Production, então fazer push agora iniciaria o deploy sem a `DATABASE_URL`; nenhum push ou deploy foi feito.
- **Webhook e cron:** o código contém o endpoint Mercado Pago `/api/webhooks/mercadopago` e a configuração local `/api/cron/mercadopago`; a URL/assinatura registrada no painel do Mercado Pago e o cron ativo não puderam ser confirmados, pois ainda não há deployment.

## Atualização após confirmação do responsável — 2026-12-03

- O responsável confirmou que adicionou `DATABASE_URL` em Production usando o valor local, e confirmou as configurações de Production e a compatibilidade do plano com o cron de cinco minutos. Nenhum segredo foi enviado por chat.
- A página integrada de variáveis Vercel não carregou as linhas após atualização, portanto não foi possível fazer uma segunda verificação independente dos valores. O resultado é registrado como confirmação do responsável, não como inspeção direta dos valores.
- Com a migration 006 aplicada e a confirmação recebida, o push autorizado para a branch Production pode ser feito para iniciar o deployment. A validação runtime e a publicação efetiva permanecem pendentes até o push.

## Atualização após correção das rotas Vercel — 2026-12-03

- **Problema identificado após o primeiro deploy:** `/api/store` respondia HTTP 200, mas rotas aninhadas retornavam `X-Vercel-Error: NOT_FOUND`. O catch-all existente não era suficiente para registrar essas rotas como funções Vercel.
- **Correção publicada:** handlers Vercel explícitos para sessão/administração, pedidos, retorno de pagamento, webhook Mercado Pago, validação de cupons e cotação de frete, todos compartilhando o runtime da aplicação. Commit `336a0572951b06582b984261d9ea2d38c2e71d05` (`fix: route nested API endpoints on Vercel`) enviado a `origin/vercel-preparation`.
- **Deploy:** o check Vercel do commit terminou com `success`. O domínio principal e `www` retornaram HTTP 200; `www` redirecionou ao domínio principal. A validação HTTPS passou pelo cliente TLS do Node. A página serviu o ponto de montagem `#app` e os assets JS/CSS retornaram HTTP 200.
- **API e banco:** `GET /api/store` retornou HTTP 200 e JSON, confirmando a rota pública e a conexão de runtime ao PostgreSQL. `GET /api/admin/session` sem credenciais retornou HTTP 200; autenticação privilegiada não foi testada. HEADs às rotas aninhadas foram respondidos pela aplicação (401/404/405, sem `X-Vercel-Error: NOT_FOUND`), confirmando o roteamento; não equivalem a testes funcionais de pagamento ou webhook.
- **Webhook e cron:** o endpoint do webhook está roteável, mas não foi enviado payload nem confirmado independentemente o cadastro/segredo no Mercado Pago. O cron está configurado em `vercel.json` e a rota respondeu HTTP 405 a HEAD; não foi chamado com GET e os registros de execução não foram inspecionados.
- **Qualidade após a correção:** `npm test` passou com 77/77 testes; `npm run build`, sintaxe dos 14 módulos API e `git diff --check` passaram. O teste PostgreSQL de integração anterior não executou casos, pois não havia banco descartável configurado.
- **Limitações restantes:** os valores das variáveis Production foram confirmados pelo responsável, mas não puderam ser inspecionados independentemente no painel. Não foram inspecionados logs runtime Vercel nem usados credenciais administrativas. A configuração externa do webhook permanece por confirmar.
- Nenhum pagamento, bootstrap administrativo, chamada GET do cron, alteração de pedidos, dados de clientes ou contas administrativas foi executado nesta correção.

## Atualização — correção do cadastro e edição de produtos — 2026-12-03

- **Causa no preço:** o formulário usava `input type="number"` para moeda brasileira. A entrada com vírgula decimal podia ser rejeitada ou interpretada de forma inconsistente pelo navegador. O campo agora usa entrada decimal em texto, mostra preços no formato `99,99` e valida/converte decimais brasileiros e entradas com agrupamento antes de enviar número ao backend.
- **Causa na criação/lista:** a verificação de preço pós-gravação procurava o produto pelo ID vazio enviado no cadastro novo; o servidor gera o ID. A confirmação agora passa a usar o ID retornado pela API antes de recarregar e validar os catálogos público e administrativo.
- **Fluxo validado:** a API continua protegida pela sessão administrativa e grava com PostgreSQL `INSERT ... ON CONFLICT (id) DO UPDATE`. Teste automatizado autenticado cobriu cadastro com ID gerado, edição do mesmo produto, retenção dos demais campos e leitura atualizada pelas APIs pública e administrativa.
- **Validação local:** `npm test` passou com 78/78 testes; `npm run build` e `git diff --check` passaram. Nenhuma alteração foi feita diretamente no banco Production ou nos dados de produtos.

## Investigação independente dos botões Salvar — 2026-12-03

- **Interface Production:** o botão existe, está habilitado e tem `type="submit"`; o hit-test retorna o próprio botão, não há IDs duplicados, e o formulário/modal está dentro de `#app`, onde os listeners delegados estão registrados. O clique real foi recebido.
- **Ponto em que a reprodução parou:** ao clicar no formulário novo vazio, a validação nativa bloqueou o `submit` por falta de nome, descrição e fotos. Nenhuma requisição de produto foi enviada nessa reprodução. Isso não prova que todas as tentativas anteriores tinham campos inválidos; por segurança, não foi enviado produto autenticado para Production.
- **API Production:** `GET /api/store` respondeu HTTP 200. `POST /api/admin/products` sem sessão respondeu HTTP 401 com mensagem de autenticação, confirmando o roteamento e a autorização. O contrato de produto é POST; edição usa o mesmo endpoint e ID para upsert. O bundle servido antes desta correção era idêntico ao build local do commit `42a3e80`.
- **Correções desta rodada:** feedback explícito para campos obrigatórios; prevenção de submits concorrentes por formulário, com botão desabilitado durante persistência/refresh e reabilitado em falhas; JSON `null`/não objeto agora recebe HTTP 400 em vez de erro interno.
- **Testes:** `npm test` passou com 78/78; `npm run build` e `git diff --check` passaram. Teste de navegador local com API simulada cobriu validação, criação, duplo clique (uma requisição), edição do mesmo ID, atualização da lista e falha da API com formulário reabilitado. Testes serverless cobrem autenticação, validação, erro de JSON e falha de persistência.
- **PostgreSQL:** o teste de integração foi executado e pulado com segurança: não há `TEST_DATABASE_URL`/confirmação de banco descartável; o Docker Engine local também não está ativo. Os testes de persistência desta rodada usam um pool isolado em memória, não um PostgreSQL real.
- **Dados Production:** nenhuma gravação, edição, pedido, pagamento, estoque ou dado de cliente foi alterado.
- **Publicação:** commit `c7a56d5` enviado a `origin/vercel-preparation`; check Vercel `success` ([deployment](https://vercel.com/a-fcbd/natal/Anp5Gd5TQ9gDPMWPbvG3R5wShvRS)). `casadenatal.site` agora serve `/assets/index-Bn037mWt.js`, byte a byte igual ao build local. Smoke checks após o deploy: `GET /api/store` HTTP 200; `GET /api/admin/session` HTTP 200 sem sessão; `POST /api/admin/products` sem sessão HTTP 401. Nenhuma operação autenticada foi enviada à Production.
