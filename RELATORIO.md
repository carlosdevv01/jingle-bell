# Relatório de implementação — Casa de Natal

**Data:** 2 de dezembro de 2026  
**Situação:** loja funcional em prévia local; ainda não publicada para vendas reais.

## Resumo

Foi criada uma loja virtual responsiva para a Casa de Natal, em português brasileiro, com catálogo, carrinho, checkout, painel administrativo e API com banco SQLite. Também foram configurados o preenchimento de endereço pelo CEP, o frete grátis promocional, o cupom de 20% e o checkout de teste do Mercado Pago restrito a Pix.

**Prévia local:** [http://127.0.0.1:5173](http://127.0.0.1:5173)

## Loja e catálogo

- Identidade da Casa de Natal, slogan, navegação, banner, categorias, promoções e rodapé.
- Layout responsivo para celular, tablet e computador.
- Categorias disponíveis: Árvores de Natal, Bolas e enfeites, Pisca-piscas, Guirlandas, Papai Noel, Presépios, Decoração de mesa e Presentes e lembrancinhas.
- Catálogo atualizado com os 18 produtos enviados, preços informados e estoque inicial de 40 unidades por produto.
- Galeria de fotos no catálogo e edição de várias fotos por produto no painel.
- As 63 fotos fornecidas foram salvas localmente. 32 miniaturas de 140 × 140 px foram substituídas por versões de 1.000 ou 1.200 px; as demais já tinham resolução de pelo menos 800 px. Todas foram verificadas como arquivos WebP válidos.
- Os produtos novos estão nas categorias árvores, bolas/enfeites, iluminação e guirlandas. As outras quatro categorias estão disponíveis, mas ainda sem produtos cadastrados.

### Produtos cadastrados

| Produto | Categoria | Preço | Estoque inicial |
|---|---|---:|---:|
| Árvore de Natal 2,10 m Cheia 1.200 Galhos Bello Festas | Árvores de Natal | R$ 179,99 | 40 |
| Árvore de Natal 2,40 m Cheia 1.400 Galhos Bello Festas | Árvores de Natal | R$ 299,99 | 40 |
| Árvore Nevada Pompom 1,80 m, 400 Galhos Bello Festas | Árvores de Natal | R$ 279,99 | 40 |
| Árvore Nevada Pompom 1,50 m, 210 Galhos Bello Festas | Árvores de Natal | R$ 149,99 | 40 |
| Árvore Nevada Flocada Lapônia 2,10 m, 1.000 Galhos | Árvores de Natal | R$ 199,99 | 40 |
| Árvore Luxo Pinheiro Neve 2,10 m, 1.062 Galhos | Árvores de Natal | R$ 299,99 | 40 |
| Kit Bolas com Estrela, 101 Peças | Bolas e enfeites | R$ 59,99 | 40 |
| Kit 101 Enfeites e Bolas Natalinas | Bolas e enfeites | R$ 69,99 | 40 |
| Kit 36 Bolas Natalinas de 5 cm | Bolas e enfeites | R$ 19,99 | 40 |
| Kit 30 Bolas Mistas de 6 cm | Bolas e enfeites | R$ 49,99 | 40 |
| Cascata LED 10 m, 400 LEDs | Pisca-piscas | R$ 29,99 | 40 |
| Pisca-pisca 100 m, 800 LEDs, 8 funções | Pisca-piscas | R$ 79,99 | 40 |
| Luzes Natalinas 50 m, 500 LEDs | Pisca-piscas | R$ 45,99 | 40 |
| Pisca-pisca Branco 50 m, 500 LEDs | Pisca-piscas | R$ 39,99 | 40 |
| Guirlanda Mandala Feliz Natal | Guirlandas | R$ 9,99 | 40 |
| Guirlanda Feliz Natal | Guirlandas | R$ 29,99 | 40 |
| Guirlanda Estrela em Tricotin | Guirlandas | R$ 99,99 | 40 |
| Guirlanda de Porta 30 cm | Guirlandas | R$ 49,99 | 40 |

Os preços promocionais anteriores não foram preenchidos porque não foram informados. Os oito produtos demonstrativos anteriores foram arquivados, não apagados, para manter o histórico. Um pedido pendente existente foi preservado.

## Carrinho, entrega e desconto

- Carrinho permite adicionar e remover produtos e alterar quantidades; o total é calculado no servidor antes da criação do pedido.
- CEP consultado no ViaCEP preenche logradouro, complemento, bairro, cidade e estado quando esses dados são fornecidos pelo serviço. Erros de consulta são exibidos e o endereço pode ser completado manualmente.
- Frete sempre grátis, com **uma única opção: entrega padrão**. O prazo exibido é **3 a 7 dias, independentemente da região**, como estimativa promocional; não há cálculo conectado a uma transportadora.
- Cupom `NATAL2026` validado no servidor, com 20% sobre o subtotal dos produtos e arredondamento para centavos.

## Pagamento

- Integração preparada com Mercado Pago Checkout Pro em ambiente de teste.
- Checkout configurado para Pix: Pix é definido como método padrão e os demais tipos configurados (cartões, boleto, ATM, saldo em conta e cartão pré-pago) são excluídos.
- O servidor só aceita atualizar o pagamento quando a resposta autenticada do Mercado Pago informa `payment_method_id: pix` e `payment_type_id: bank_transfer`.
- Retorno e webhook consultam o Mercado Pago; o webhook valida assinatura HMAC. A aprovação exibida pelo navegador, sozinha, não confirma pagamento.
- A loja não armazena dados de pagamento.

## Administração, dados e segurança

- Painel protegido por conta administrativa, com cadastro/edição de produtos, preço, fotos e estoque; consulta de pedidos e clientes; atualização de status e código de rastreamento.
- Senhas administrativas armazenadas com hash usando scrypt; sessão em cookie HttpOnly com validade de 8 horas e bloqueio após 8 tentativas de login falhas por 15 minutos.
- API Node.js e banco SQLite local. Migrações adicionaram galeria de imagens e arquivamento de produtos sem apagar pedidos.
- O aviso de privacidade informa os usos de CEP, dados de pedido e pagamento; ainda precisa ser completado com os dados do controlador, canal de atendimento LGPD e regras de retenção.
- A API envia cabeçalhos de segurança e valida a origem das requisições administrativas quando o cabeçalho `Origin` está presente.

## Verificações realizadas

- `npm test`: **6 testes passaram**, incluindo configuração da preferência Pix e rejeição de pagamentos que não sejam Pix.
- `npm run build`: verificação TypeScript e build Vite concluídos.
- API verificada com 18 produtos ativos, 63 fotos e estoque inicial correto.
- A API retorna uma só opção de entrega e rejeita a opção expressa.
- A tela de checkout foi verificada com uma opção de entrega e informação de pagamento exclusivamente Pix.

## Pendências antes de operar comercialmente

1. O arquivo `.env` não está configurado neste ambiente. Por isso, `paymentConfigured` está falso, o botão de pagamento fica desabilitado e **não foi possível realizar uma compra de teste**. Para testar, configure um access token `TEST-...`, o segredo do webhook e uma URL pública HTTPS no `.env`, conforme o `README.md`.
2. Esta versão recusa credenciais de produção. A publicação requer revisão e habilitação explícita do fluxo de produção.
3. Frete e prazo são promocionais/estimados. Integração real de cotação, etiqueta e rastreamento depende de configurar um provedor de frete.
4. Antes da operação comercial, configurar domínio HTTPS, backups, monitoramento e banco adequado para produção; revisar LGPD, atendimento e retenção de dados.

## Como executar a prévia

Com Node.js 22.9 ou superior, execute `npm install` e `npm run dev`; depois acesse [http://127.0.0.1:5173](http://127.0.0.1:5173). As instruções de configuração do sandbox estão no [README.md](./README.md).
