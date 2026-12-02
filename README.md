# Casa de Natal

Loja virtual em português para a Casa de Natal, com catálogo editável, carrinho, checkout com preenchimento de endereço pelo CEP (ViaCEP), frete grátis promocional e cupom `NATAL2026` (20% de desconto). O catálogo migrado contém 26 produtos.

## Prévia local

1. Instale o Node.js 22.9 ou superior.
2. Copie `.env.example` para `.env` e configure `DATABASE_URL` para o PostgreSQL migrado.
3. Execute `npm install` e `npm run db:migrate -- --apply` para aplicar migrations pendentes.
4. Execute `npm run dev` e abra `http://localhost:8080`.
5. No rodapé, acesse **Acesso administrativo** e crie a conta inicial com uma senha de pelo menos 12 caracteres.

O painel permite cadastrar produtos e fotos HTTPS, ajustar preço/estoque, consultar pedidos/clientes e atualizar o status dos pedidos. Todos os dados operacionais ficam em PostgreSQL via `DATABASE_URL`; não há fallback SQLite.

## PostgreSQL em runtime

O backend carrega `.env` pelos scripts `start` e `dev:api`, conecta ao PostgreSQL via `DATABASE_URL` e falha no startup se a variável ou a migration runtime estiver ausente. Não use `DATABASE_URL` no frontend. O runtime não cria schema automaticamente e não semeia catálogo de demonstração.

O schema versionado em `server/db/migrations/` cobre:

- Produtos, estoque e imagens.
- Pedidos com IDs, status, valores, cupons/descontos, dados de cliente/endereço, itens e dados de pagamento.
- Clientes como uma view derivada dos snapshots JSON dos pedidos, como no painel atual; itens também são materializados em `order_items`.
- Administradores (hash e salt), histórico de migrations da aplicação, fila durável `mercadopago_webhooks` e recibos idempotentes `pagbank_webhooks`.
- Identificação `payment_provider`: pedidos existentes com referências ou descrição Mercado Pago são classificados como `mercadopago`; pedidos marcados PagBank são classificados como `pagbank`; pedidos antigos sem evidência suficiente ficam como `legacy`. IDs, referências, payloads, QR Codes e status de pagamentos antigos não são reescritos.

Os dados migrados residem em PostgreSQL; os SQLite originais permanecem preservados e são usados apenas pelo importador histórico em modo somente leitura. `DATABASE_URL` é consumida somente pelo backend/importador; nunca é enviada ao navegador. Configure-a no ambiente do servidor ou em `.env` local, sem incluir valores reais em arquivos versionados.

### Inspecionar e executar

`npm run db:migrate` lista as migrations versionadas sem conectar; `npm run db:migrate -- --apply` aplica as pendentes mediante comando explícito. Para uma nova importação histórica, `npm run db:sqlite:plan` lê os SQLite em modo somente leitura; a importação, se necessária, requer revisão e comando explícito. O importador nunca altera nem apaga os arquivos SQLite.

As fontes são registradas por hash lógico em `sqlite_migration_sources`, para impedir uma segunda importação divergente. Conflitos de linhas com chave compartilhada são registrados em `sqlite_migration_conflicts`; colisões de IDs de pedido com dados diferentes interrompem a importação. O inventário inclui as filas Mercado Pago disponíveis, sem reinterpretar seus estados. As migrations têm arquivos `up`/`down`; rollback é recusado se houver dados de aplicação no PostgreSQL.

O backend já utiliza PostgreSQL para as operações da loja. Os arquivos SQLite e o importador permanecem apenas como histórico/recuperação; não são fallback de runtime. Para Vercel, ainda será necessário adaptar o servidor HTTP e as sessões em memória à arquitetura serverless. Mantenha os SQLite originais e faça backups do PostgreSQL.

## Pagamentos e entregas

Novos pedidos usam Pix pela **Orders API do PagBank em Sandbox**. O backend calcula valores a partir do catálogo PostgreSQL e, em uma transação, reserva o estoque e grava o pedido com a chave idempotente, o payload original cifrado e a expiração do Pix antes de chamar o PagBank. Retries reutilizam exatamente a mesma chave e corpo. O texto copia e cola e a imagem do QR Code são guardados no PostgreSQL.

Para configurar o Sandbox, copie `.env.example` para `.env` e defina:

- `PAGBANK_ENVIRONMENT=sandbox`.
- `PAGBANK_ACCESS_TOKEN` com o token da aplicação PagBank Sandbox.
- `PAGBANK_REQUEST_ENCRYPTION_KEY` como chave Base64 que decodifica para 32 bytes. Preserve a chave enquanto houver tentativas PagBank pendentes; sem ela não é possível recuperar os payloads cifrados.
- `PUBLIC_BASE_URL` com a origem HTTPS pública da loja, necessária para notificações.

O checkout permanece desabilitado sem essas configurações. O CPF/CNPJ, exigido pela API, é armazenado apenas dentro do payload cifrado; nunca é registrado em logs nem enviado ao frontend após o checkout. O ambiente de produção está bloqueado nesta implementação. Não há variável separada `PAGBANK_WEBHOOK_SECRET`: a documentação oficial valida `x-authenticity-token` pelo SHA-256 do token de acesso, hífen e corpo HTTP bruto da notificação. O token não é enviado ao navegador nem registrado nos logs.

O endpoint PagBank recebe notificações por POST em `${PUBLIC_BASE_URL}/api/webhooks/pagbank`, valida a assinatura e consulta `GET /orders/{order_id}` antes de atualizar o pedido. A notificação nunca confirma pagamento por si só: o status só é aprovado se a cobrança Pix retornada pela API estiver `PAID`, com referência, moeda e valor iguais ao pedido. A assinatura do corpo é registrada com chave única no PostgreSQL; reenvios não repetem efeitos, e atualização do pedido e retorno de estoque usam transações e bloqueios de linha. Falhas de consulta retornam HTTP 503 para permitir retentativas do provedor.

Quando o PagBank confirma `PAID`, o pagamento passa para `approved` e um pedido ainda em `Aguardando pagamento` avança para `Em separação`. Essa transição não altera pedidos já aprovados nem regride pedidos em separação, enviados ou entregues; o status de pagamento permanece separado do andamento operacional, e a reserva de estoque não é repetida.

Um worker persistente reconcilia pedidos PagBank pendentes e tentativas com resultado indeterminado. Se o ID do pedido remoto ainda não foi salvo, repete o POST usando o payload cifrado, a mesma chave idempotente e a mesma expiração; após recuperar o ID, consulta o pedido pela API antes de atualizar seu estado. Reservas só são liberadas quando a API confirma um estado terminal (`DECLINED`, `CANCELED`/`CANCELLED` ou `EXPIRED`); se a API ainda retorna `WAITING` ou está indisponível, o estoque continua reservado e a consulta é retentada. A migration aditiva `004_pagbank_reconciliation` deve ser aplicada antes de iniciar esta versão (`npm run db:migrate -- --apply`).

O Mercado Pago continua disponível somente para consultar e tratar pagamentos de pedidos antigos. As variáveis `MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET` e `MERCADOPAGO_ENVIRONMENT` permanecem no exemplo até que não existam mais pedidos antigos dependentes delas; o fluxo novo não cria cobranças Mercado Pago e seus webhooks não podem atualizar pedidos PagBank. O pedido antigo sem evidência suficiente continua `legacy`.

O runtime usa PostgreSQL e não consulta `DATABASE_PATH`. O processo de deploy ainda precisa considerar a arquitetura serverless da Vercel, e a integração Pix deve permanecer em Sandbox até revisão e autorização explícitas para produção.

O painel administrativo mostra o status confirmado do pagamento e só permite preparar/enviar pedidos aprovados. Pagamentos recusados ou cancelados liberam estoque uma única vez. A geração/visualização do QR Code nunca é considerada aprovação: a confirmação é consultada no servidor.

O CEP é enviado ao serviço público ViaCEP para preencher o endereço. Há uma única opção de entrega padrão, grátis, com prazo estimado de 3 a 7 dias para qualquer região do Brasil; prazo e frete não são calculados por uma transportadora. Etiqueta, rastreamento e consulta real de transportadora ainda dependem de integração de frete. A integração de pagamentos deve continuar em sandbox até que uma revisão de produção autorize explicitamente credenciais, URLs e rotinas de monitoramento apropriadas; esta versão não aceita credenciais de produção. Antes de operar comercialmente, revise o aviso LGPD, publique canal de privacidade e política de retenção, configure domínio HTTPS, backups, monitoramento e banco de dados gerenciado apropriado para produção.

Referências oficiais: [Criar pedido com QR Code Pix](https://developer.pagbank.com.br/reference/criar-pedido-com-qr-code-pix-v2), [Consultar pedido](https://developer.pagbank.com.br/reference/consultar-pedido), [Webhooks](https://developer.pagbank.com.br/reference/webhooks), [Validar autenticidade da notificação](https://developer.pagbank.com.br/reference/confirmar-autenticidade-da-notificacao) e [Chaves de idempotência](https://developer.pagbank.com.br/docs/chaves-publicas-e-de-idempotencia).

## Comandos

- `npm run dev`: inicia API e prévia Vite.
- `npm run typecheck`: verifica os tipos TypeScript.
- `npm test`: executa os testes de pagamentos e preparação PostgreSQL.
- `npm run build`: verifica os tipos e gera `dist/`.
- `npm start`: inicia a API e serve o build de produção.
- `npm run db:migrate`: lista migrations PostgreSQL (dry-run).
- `npm run db:migrate -- --apply`: aplica migrations PostgreSQL.
- `npm run db:sqlite:plan`: pré-visualiza a importação SQLite (somente leitura).
- `npm run db:sqlite:import -- --catalog-source=<arquivo>`: prepara schema e importa ambos os SQLite; não executar em produção sem revisão e backup.
