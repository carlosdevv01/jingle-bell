# COMPRA CERTA

Loja virtual em português com catálogo, carrinho, checkout exclusivamente Pix pelo Mercado Pago e painel administrativo. O runtime usa PostgreSQL; importadores SQLite continuam disponíveis apenas para migrações explicitamente iniciadas. A interface Compra Certa preserva o catálogo e as categorias já existentes no backend.

## Arquitetura

- **Frontend:** Vite gera arquivos estáticos em `dist/`.
- **API:** `api/[...path].mjs` encaminha `/api/*` para `server/server.mjs` em Functions Node.js.
- **Desenvolvimento:** `npm run dev` inicia a API local e o Vite.
- **Banco:** PostgreSQL via `DATABASE_URL`; não há fallback SQLite no runtime.
- **Fotografias de produtos:** Vercel Blob público, com upload autenticado no servidor e URLs persistentes; o token nunca é enviado ao navegador.
- **Pagamentos:** uma integração ativa: Mercado Pago, PIX apenas. `api/cron/mercadopago.mjs` tenta novamente os webhooks pendentes.
- **Estoque:** pedido, itens e reserva são gravados na mesma transação PostgreSQL; aprovação mantém a reserva e rejeição, cancelamento ou expiração confirmados liberam o estoque uma vez.

O build não conecta ao banco nem aplica migrations. O runtime valida o schema necessário na inicialização.

## Desenvolvimento

1. Use Node.js 22.x e execute `npm ci`.
2. Copie `.env.example` para `.env`, preenchendo os valores com um banco de desenvolvimento isolado e credenciais Mercado Pago de teste.
3. Crie/conecte um armazenamento Vercel Blob público ao projeto nos ambientes Production, Preview e Development. Em Vercel, a conexão usa OIDC; para desenvolvimento local, mantenha `CASA_PRODUCT_BLOB_STORE_ID` e `CASA_PRODUCT_BLOB_READ_WRITE_TOKEN` no `.env` (ou obtenha-os com `vercel env pull`). Nunca use ou publique o token no frontend.
4. Revise e aplique migrations apenas no banco de desenvolvimento escolhido: `npm run db:migrate -- --apply`.
5. Execute `npm run dev` e abra `http://127.0.0.1:8080`.
6. Configure a conta administrativa no rodapé; use senha de pelo menos 12 caracteres.

`npm run db:migrate` sem `--apply` apenas lista migrations. Não execute migrations em Production sem revisão e autorização explícitas.

## Variáveis de ambiente

Configure no servidor, nunca em `VITE_*`:

| Variável | Uso |
|---|---|
| `DATABASE_URL` | PostgreSQL isolado do ambiente |
| `CASA_PRODUCT_BLOB_STORE_ID` | ID do Blob Store público conectado ao projeto; configurado pela Vercel e usado junto ao OIDC |
| `CASA_PRODUCT_BLOB_READ_WRITE_TOKEN` | Token read-write específico do store público, somente no servidor/local; fallback quando OIDC não está disponível |
| `BLOB_READ_WRITE_TOKEN` | Fallback compatível para tokens Blob sem prefixo; mantenha somente no servidor/local |
| `MERCADOPAGO_ENVIRONMENT` | `test` em Development/Preview; `production` somente no deployment Production |
| `MERCADOPAGO_ACCESS_TOKEN` | Token `TEST-` em Development/Preview ou token real `APP_USR-` em Production |
| `MERCADOPAGO_WEBHOOK_SECRET` | Segredo usado para validar a assinatura do webhook |
| `PUBLIC_BASE_URL` | Origem HTTPS pública, usada na notificação de pagamento |
| `CRON_SECRET` | Segredo para autenticar o Cron; use um valor diferente em cada ambiente. |
| `PORT`, `HOST`, `NODE_ENV` | Opções do servidor local |
| `SHIPPING_API_TOKEN`, `SHIPPING_PROVIDER` | Opcionais; não ativam cotação externa de frete |
| `TEST_DATABASE_URL`, `TEST_DATABASE_DISPOSABLE` | Exclusivas do teste PostgreSQL opt-in |

`VERCEL`, `VERCEL_ENV` e `VERCEL_URL` são variáveis de plataforma. Preserve seus escopos por ambiente; nunca use credenciais Production em Development ou Preview.
`CRON_SECRET` autentica chamadas ao endpoint Cron; configure um valor independente em cada ambiente e nunca o inclua em arquivos versionados.
O armazenamento Blob deve estar conectado ao projeto e permitir leitura pública das fotografias da loja. O runtime envia arquivos raster JPG/JPEG, PNG ou WEBP (até 4 MB cada e 12 imagens por produto, respeitando o limite de requisição da Function) somente após autenticar a sessão administrativa e validar o tipo/tamanho no servidor. Nenhuma imagem é gravada no disco local.

## Pagamentos e compatibilidade histórica

O checkout cria pagamentos PIX diretamente pela API Mercado Pago, usando chave idempotente por pedido. A resposta precisa corresponder ao pedido, moeda e total, e conter QR Code e código copia e cola. O webhook valida a assinatura HMAC, enfileira o ID e consulta o pagamento autenticado na API antes de atualizar o pedido. A fila persistente e o cron permitem retries; atualizações repetidas são idempotentes.

Somente pagamentos PIX são aceitos para novos pedidos e confirmações. Cartão, boleto, saldo ou outro provedor não são habilitados.

Registros históricos com `PAGBANK`/`pagbank` são preservados como foram gravados. O runtime não os converte, consulta no provedor antigo nem os altera via webhook Mercado Pago. O schema e os arquivos de migrations antigos continuam versionados para compatibilidade dos bancos existentes; não há migração automática de registros históricos.

## Rotas de pagamento

| Método | Rota | Finalidade |
|---|---|---|
| `POST` | `/api/orders` | Reserva estoque e cria cobrança PIX |
| `GET` | `/api/orders/:id/payment` | Consulta o estado confirmado do pagamento |
| `POST` | `/api/webhooks/mercadopago` | Recebe notificações autenticadas |
| `GET` | `/api/payments/return` | Confirma o pagamento Mercado Pago após retorno |
| `GET` | `/api/cron/mercadopago` | Reconcilia pagamentos pendentes, processa webhooks/retries e limpa dados temporários |

As demais rotas da loja e da administração continuam disponíveis pelo adaptador `/api/[...path].mjs`. O cron usa `CRON_SECRET`, reconcilia até três pedidos e processa até três jobs da fila por chamada; está agendado a cada cinco minutos. A Vercel executa schedules no deployment Production. O Preview não deve usar banco ou credenciais de Production.

O painel usa `POST /api/admin/product-images` para enviar as imagens ao Blob, `POST /api/admin/products` para criar/editar produtos e `DELETE /api/admin/products/:id` para arquivar. O arquivamento define `active = FALSE`, mantém o registro e remove o anúncio da vitrine pública; pedidos e informações financeiras não são apagados.
Produtos identificados pelo selo `DEMONSTRAÇÃO` são exibidos como itens fictícios, sem estoque e sem venda: a vitrine os identifica como demonstração e a API de pedidos rejeita tentativas de compra.

A aba **Marketing** do painel administrativo prepara publicações estáticas (sem vídeo) para produtos ativos, em estoque, com preço válido e fotografia cadastrada. A arte 9:16 (1080 × 1920) é montada no navegador a partir da foto original, preservando a proporção com ajuste `contain`, sem filtro ou recorte. Título, logotipo, preço e chamada ficam na área segura central; a prévia simula as regiões de interface do TikTok (15% superior, 25% inferior e 10% laterais). A arte pode ser baixada como PNG; a legenda usa os dados atuais do produto e seu link público. A publicação é manual: a pessoa administradora baixa a imagem, copia/revisa a legenda e escolhe abrir o TikTok após uma confirmação. O TikTok Content Posting API suporta fotos, mas não há neste projeto um app TikTok Developer com o escopo `video.publish` aprovado/autorizado nem domínio de mídia verificado; sem essa configuração não é possível publicar pela API. A integração oficial exige ainda consultar as opções atuais do criador antes de publicar. A publicação manual é o fallback disponível; não há publicação automática.

## PostgreSQL e migrations

As migrations SQL versionadas ficam em `server/db/migrations/`. O runtime exige as versões `001`–`006`; a migration 006 adiciona recuperação de pagamentos e rate limiting e deve ser revisada/aplicada em um banco isolado antes de atualizar o runtime. Algumas versões antigas incluem nomes de tabelas/colunas PagBank; são a trilha histórica do schema e permanecem sem alterações para não quebrar bancos existentes nem apagar dados. Nenhuma migration é aplicada no build ou no runtime.

O helper `.admin-bootstrap-once.mjs` continua sendo uma ferramenta administrativa manual, fora do runtime. Ele valida endpoint, projeto e branch Production via API Neon e exige a confirmação textual `CREATE_ADMIN_ON_CONFIRMED_NEON_PRODUCTION` antes da transação. Solicita a senha duas vezes sem exibi-la. Para uso manual, requer `DATABASE_URL`, `NEON_API_KEY`, `NEON_PROJECT_ID` e `NEON_PRODUCTION_BRANCH_ID` no ambiente do processo; as três variáveis `NEON_*` são somente para essa verificação pontual e não devem ser configuradas na Vercel. Não foi executado; não o rode sem autorização explícita.

## Verificação

- `npm test`: testes unitários de PIX, estados, assinatura e fila de webhooks, estoque, migrations e adaptador serverless.
- `npm run test:postgres`: integração opt-in, somente com banco descartável marcado explicitamente; não aplica migrations e remove apenas os dados criados pelo teste.
- `npm run build`: TypeScript e bundle Vite.
- `npm start`: inicia o servidor local.

## Deploy e Production

Antes de habilitar Production:

1. Confirme no painel da Vercel o projeto, repositório, branch `vercel-preparation` e Node.js 22.x.
2. Configure as variáveis obrigatórias por ambiente; mantenha banco, tokens e segredos de Preview separados de Production.
3. Confirme que o domínio tem associação e HTTPS válidos antes de usar sua origem em `PUBLIC_BASE_URL`.
4. Verifique que o plano permite o Cron `*/5 * * * *` (Pro ou Enterprise); não contorne limites com agendadores externos.
5. Valide o fluxo em Preview e confirme backups, schema e monitoramento.
6. Revise as migrations e obtenha autorização específica antes de qualquer alteração no banco. O build/runtime não aplica migrations automaticamente.

Não execute deploy, migration, pagamento real ou webhook de Production sem autorização específica.
