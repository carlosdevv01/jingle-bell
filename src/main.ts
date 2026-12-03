import "./style.css";

type Product = {
  id: string;
  name: string;
  category: string;
  description: string;
  price: number;
  compareAt: number | null;
  stock: number;
  image: string;
  images: string[];
  active: boolean;
  badge: string;
};

type CartLine = { id: string; quantity: number };
type ShippingOption = { id: string; name: string; price: number; days: string };
type StoreData = { products: Product[]; categories: string[]; paymentConfigured: boolean; paymentConfigurationMessage: string; shippingConfigured: boolean };
type AdminData = { products: Product[]; orders: Order[]; customers: Customer[] };
type Customer = { name: string; email: string; phone: string };
type Order = {
  id: string;
  createdAt: string;
  status: string;
  customer: Customer;
  address: Record<string, string>;
  items: Array<{ name: string; quantity: number; unitPrice: number }>;
  subtotal: number;
  shipping: number;
  discount: number;
  couponCode?: string | null;
  total: number;
  payment: string;
  paymentStatus?: string;
  trackingCode?: string | null;
};

const FREE_SHIPPING_OPTIONS: ShippingOption[] = [
  { id: "standard", name: "Entrega padrão — grátis na Promoção de Natal", price: 0, days: "Prazo confirmado conforme o CEP" }
];
const app = document.querySelector<HTMLDivElement>("#app")!;
const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const initialCart: CartLine[] = JSON.parse(localStorage.getItem("casa-cart") || "[]");
let cepLookupTimer: number | undefined;
let lastCepLookup = "";
let pixPaymentPollTimer: number | undefined;
const state: {
  products: Product[];
  categories: string[];
  paymentConfigured: boolean;
  paymentConfigurationMessage: string;
  cart: CartLine[];
  checkoutKey: string;
  activeCategory: string;
  search: string;
  shippingOptions: ShippingOption[];
  selectedShipping: number;
  couponCode: string;
  couponPercent: number;
  adminAuthenticated: boolean;
  adminSetupRequired: boolean;
  adminData: AdminData | null;
  adminTab: "products" | "orders" | "customers";
  editingProduct: Product | null;
} = {
  products: [],
  categories: [],
  paymentConfigured: false,
  paymentConfigurationMessage: "",
  cart: initialCart,
  checkoutKey: "",
  activeCategory: "Todos",
  search: "",
  shippingOptions: [],
  selectedShipping: 0,
  couponCode: "",
  couponPercent: 0,
  adminAuthenticated: false,
  adminSetupRequired: false,
  adminData: null,
  adminTab: "products",
  editingProduct: null
};
const checkoutAttemptStorageKey = "casa-checkout-attempt";
const submittingProductForms = new WeakSet<HTMLFormElement>();

function cartSignature() {
  return JSON.stringify([...state.cart]
    .map(({ id, quantity }) => ({ id, quantity }))
    .sort((left, right) => left.id.localeCompare(right.id)));
}

function clearCheckoutAttempt() {
  state.checkoutKey = "";
  localStorage.removeItem(checkoutAttemptStorageKey);
}

function checkoutKeyForCurrentCart() {
  const signature = cartSignature();
  const saved = localStorage.getItem(checkoutAttemptStorageKey);
  if (saved) {
    const attempt = JSON.parse(saved) as { cart: string; key: string };
    if (attempt.cart === signature && /^[\da-f-]{36}$/i.test(attempt.key)) {
      state.checkoutKey = attempt.key;
      return attempt.key;
    }
  }
  const key = crypto.randomUUID();
  state.checkoutKey = key;
  localStorage.setItem(checkoutAttemptStorageKey, JSON.stringify({ cart: signature, key }));
  return key;
}

const e = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]!);
const formatMoney = (value: number) => money.format(value);
const formatPriceInput = (value: number | null) => value == null ? "" : value.toFixed(2).replace(".", ",");
function parsePriceInput(value: FormDataEntryValue | undefined): number | null {
  const raw = String(value ?? "").trim().replace(/\s/g, "");
  if (!raw) return null;
  const lastComma = raw.lastIndexOf(",");
  const lastPeriod = raw.lastIndexOf(".");
  let normalized = raw;
  if (lastComma >= 0 && lastPeriod >= 0) {
    const decimalSeparator = lastComma > lastPeriod ? "," : ".";
    const groupingSeparator = decimalSeparator === "," ? "." : ",";
    const decimalIndex = raw.lastIndexOf(decimalSeparator);
    const integerPart = raw.slice(0, decimalIndex);
    const decimalPart = raw.slice(decimalIndex + 1);
    if (!/^\d{1,2}$/.test(decimalPart)) return null;
    if (integerPart.includes(groupingSeparator)) {
      const groups = integerPart.split(groupingSeparator);
      if (!/^\d{1,3}$/.test(groups[0]) || groups.slice(1).some((group) => !/^\d{3}$/.test(group))) return null;
    }
    normalized = `${integerPart.split(groupingSeparator).join("")}.${decimalPart}`;
  } else if (lastComma >= 0) {
    normalized = raw.replace(",", ".");
  }
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}
const cartCount = () => state.cart.reduce((sum, line) => sum + line.quantity, 0);
const findProduct = (id: string) => state.products.find((product) => product.id === id);
const cartSubtotal = () => state.cart.reduce((sum, line) => sum + (findProduct(line.id)?.price || 0) * line.quantity, 0);
const safeImage = (image: string) => /^https:\/\//i.test(image) || image.startsWith("/") ? image : "";

async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...options.headers }
  });
  const result = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(result.error || "Não foi possível concluir a solicitação.");
  return result;
}

function persistCart() {
  clearCheckoutAttempt();
  localStorage.setItem("casa-cart", JSON.stringify(state.cart));
  render();
}

function productCard(product: Product) {
  const discountPercent = product.compareAt && product.compareAt > product.price
    ? Math.round((product.compareAt - product.price) / product.compareAt * 100)
    : 0;
  const outOfStock = product.stock < 1;
  return `<article class="product-card">
    <button class="product-photo" data-action="product-gallery" data-id="${e(product.id)}" aria-label="Ver detalhes e fotos de ${e(product.name)}">
      <img src="${e(safeImage(product.image))}" alt="${e(product.name)}" loading="lazy" />
      <span class="photo-fallback" aria-hidden="true">${["🎄", "✨", "💡", "🌿", "🎅", "✧", "🕯️", "🎁"][state.categories.indexOf(product.category)] || "✦"}</span>
      ${product.badge ? `<span class="product-badge">${e(product.badge)}</span>` : ""}
      <span class="photo-category">${e(product.category)}</span>
      <span class="photo-view-hint">Ver detalhes</span>
      ${product.images.length > 1 ? `<span class="photo-count">${product.images.length} fotos</span>` : ""}
    </button>
    <div class="product-info">
      <div class="product-title-row"><h3>${e(product.name)}</h3><span class="stock-dot ${outOfStock ? "empty" : ""}"></span></div>
      <p class="product-description">${e(product.description)}</p>
      <div class="product-bottom"><div>
        ${product.compareAt && product.compareAt > product.price ? `<span class="old-price">${formatMoney(product.compareAt)}</span>` : ""}
        ${discountPercent ? `<span class="discount-label">−${discountPercent}%</span>` : ""}
        <strong class="price">${formatMoney(product.price)}</strong>
      </div>
      <button class="add-button" data-action="add" data-id="${e(product.id)}" ${outOfStock ? "disabled" : ""} aria-label="Adicionar ao carrinho">
        ${outOfStock ? "Esgotado" : '<span aria-hidden="true">+</span> Adicionar'}
      </button></div>
      <p class="stock-label">${outOfStock ? "Produto indisponível no momento." : `${product.stock} ${product.stock === 1 ? "unidade" : "unidades"} disponíveis`}</p>
    </div>
  </article>`;
}

function render() {
  const filtered = state.products.filter((product) => {
    const categoryMatches = state.activeCategory === "Todos" || product.category === state.activeCategory;
    const searchMatches = `${product.name} ${product.description} ${product.category}`.toLowerCase().includes(state.search.toLowerCase());
    return categoryMatches && searchMatches;
  });
  app.innerHTML = `
    <div class="announcement"><span>✦</span> Promoção de Natal: frete grátis em todos os pedidos <span>✦</span></div>
    <header class="site-header">
      <a class="brand" href="#" data-action="home" aria-label="Casa de Natal, início">
        <span class="brand-mark" aria-hidden="true">✳</span><span class="brand-name">casa <b>de natal</b><small>SEU NATAL COMEÇA AQUI</small></span>
      </a>
      <nav class="main-nav" aria-label="Navegação principal">
        <a href="#colecao">Coleção</a><a href="#categorias">Categorias</a><a href="#como-comprar">Como comprar</a><a href="#ofertas">Ofertas</a><a href="#sobre">Nossa história</a>
      </nav>
      <div class="header-actions">
        <label class="search-box"><span aria-hidden="true">⌕</span><input id="search-input" type="search" placeholder="O que você procura?" value="${e(state.search)}" aria-label="Buscar produtos"></label>
        <button class="icon-button admin-shortcut" data-action="admin" aria-label="Área administrativa" title="Área administrativa">♙</button>
        <button class="icon-button cart-button" data-action="cart" aria-label="Abrir sacola">♧<span class="cart-count">${cartCount()}</span></button>
      </div>
    </header>
    <main>
      <section class="hero">
        <div class="hero-copy"><span class="eyebrow"><span class="spark">✦</span> A magia mora nos detalhes</span>
          <h1>O encanto do Natal<br/>começa <em>em casa.</em></h1>
          <p>Encontre tudo para criar momentos inesquecíveis, celebrar tradições e vestir sua casa de alegria.</p>
          <a class="hero-help-link" href="#como-comprar">Como funciona a compra? <span aria-hidden="true">→</span></a>
          <a class="button button-light" href="#colecao">Descobrir coleção <span aria-hidden="true">→</span></a>
          <div class="hero-footnote"><span>✴</span> Feito para celebrar junto</div>
        </div>
        <div class="hero-art" role="img" aria-label="Ambiente natalino acolhedor com árvore decorada">
          <div class="hero-image"></div><div class="hero-stamp"><span>desde</span><strong>o primeiro<br/>brilho</strong><i>✦</i></div>
          <div class="hero-caption">Um Natal com a sua cara <span>—</span> Casa de Natal</div>
        </div>
        <div class="hero-snow" aria-hidden="true">✦　·　✧　　· ✦　·　✧</div>
      </section>
      <section class="trust-strip" aria-label="Benefícios da loja">
        <div><span class="trust-icon">♧</span><span><b>Entrega para todo o Brasil</b><small>Seu Natal chega até você</small></span></div>
        <div><span class="trust-icon">♡</span><span><b>Escolhas cheias de carinho</b><small>Detalhes para guardar na memória</small></span></div>
        <div><span class="trust-icon">✧</span><span><b>Compra protegida</b><small>Pagamento seguro via Mercado Pago</small></span></div>
      <section class="how-to-section section-wrap" id="como-comprar">
        <div class="section-heading"><div><span class="eyebrow dark">SIMPLES DO INÍCIO AO FIM</span><h2>Como comprar <em>na Casa de Natal</em></h2></div></div>
        <ol class="how-to-grid">
          <li><span>1</span><div><h3>Escolha seus favoritos</h3><p>Explore as categorias, abra os detalhes e confira fotos, descrição e preço de cada peça.</p></div></li>
          <li><span>2</span><div><h3>Revise sua sacola</h3><p>Adicione produtos, ajuste as quantidades e confira o subtotal e o frete grátis antes de continuar.</p></div></li>
          <li><span>3</span><div><h3>Informe a entrega e pague</h3><p>Preencha seus dados e pague com Pix pelo Mercado Pago. O pedido só aparece como pago depois da confirmação do provedor.</p></div></li>
        </ol>
        <p class="payment-method-disclosure">No momento, o checkout aceita Pix via Mercado Pago; cartão e outros meios não estão disponíveis.</p>
      </section>
      </section>
      <section class="category-section section-wrap" id="categorias">
        <div class="section-heading"><div><span class="eyebrow dark">ENCONTRE SEU ENCANTO</span><h2>Um Natal para <em>cada cantinho</em></h2></div>
          <button class="text-link" data-action="category" data-category="Todos">Ver tudo <span>→</span></button></div>
        <div class="category-grid">${state.categories.map((category, index) => `<button class="category-tile category-${index + 1}" data-action="category" data-category="${e(category)}">
          <span class="category-symbol">${["♧", "✧", "☼", "❋", "♙", "✦", "♨", "♡"][index]}</span><span>${e(category)}</span><i>↗</i>
        </button>`).join("")}</div>
      </section>
      <section class="collection-section section-wrap" id="colecao">
        <div class="section-heading collection-heading"><div><span class="eyebrow dark">ESCOLHIDOS COM CARINHO</span><h2>${state.activeCategory === "Todos" ? "Os queridinhos da temporada" : e(state.activeCategory)}</h2><p>Peças especiais para deixar sua casa no clima mais gostoso do ano.</p></div>
          <div class="collection-controls"><select id="category-select" aria-label="Filtrar por categoria"><option>Todos</option>${state.categories.map((category) => `<option ${state.activeCategory === category ? "selected" : ""}>${e(category)}</option>`).join("")}</select><a class="text-link" href="#colecao">Ver coleção <span>→</span></a></div>
        </div>
        ${filtered.length ? `<div class="product-grid">${filtered.map(productCard).join("")}</div>` : `<div class="empty-state">Não encontramos produtos com esse filtro. <button class="text-link" data-action="category" data-category="Todos">Ver todos</button></div>`}
      </section>
      <section class="offer-banner" id="ofertas"><div class="offer-decoration" aria-hidden="true">✦</div><div><span class="eyebrow">UM PRESENTE PARA VOCÊ</span><h2>O melhor do Natal<br/>tem um toque <em>especial.</em></h2><p>Use o cupom NATAL2026 no checkout e ganhe 20% de desconto, além de frete grátis.</p><a class="button button-light" href="#colecao">Escolher presentes <span>→</span></a></div><div class="offer-side"><span>✴</span><b>USE O CUPOM</b><strong>20<small>%</small></strong><i>NATAL2026</i></div></section>
      <section class="story-section section-wrap" id="sobre"><div class="story-symbol" aria-hidden="true"><span>✳</span></div><div><span class="eyebrow dark">FEITO DE TRADIÇÃO E AFETO</span><h2>Mais do que decorar.<br/><em>É criar memórias.</em></h2><p>A Casa de Natal nasceu do amor por reunir pessoas, acender luzes e transformar pequenos momentos em grandes lembranças. Escolhemos cada detalhe para que o seu Natal tenha o calor de casa.</p><a class="text-link" href="https://instagram.com/lojacasadenatal" target="_blank" rel="noreferrer">Acompanhe <b>@lojacasadenatal</b> <span>↗</span></a></div></section>
    </main>
    <footer class="site-footer"><div class="footer-main">
      <div class="footer-brand"><a class="brand brand-footer" href="#" data-action="home"><span class="brand-mark">✳</span><span class="brand-name">casa <b>de natal</b><small>SEU NATAL COMEÇA AQUI</small></span></a><p>Seu Natal começa aqui!<br/>Detalhes cheios de afeto para celebrar.</p></div>
      <div><h3>Explore</h3><a href="#colecao">Nossa coleção</a><a href="#categorias">Categorias</a><a href="#como-comprar">Como comprar</a><a href="#ofertas">Ofertas especiais</a></div>
      <div><h3>Atendimento</h3><a href="https://instagram.com/lojacasadenatal" target="_blank" rel="noreferrer">Fale com a gente no Instagram</a><a href="https://instagram.com/lojacasadenatal" target="_blank" rel="noreferrer">@lojacasadenatal</a></div>
      <div class="footer-news"><h3>Uma dose de encanto</h3><p>Novidades e inspiração para um Natal inesquecível.</p><a class="footer-instagram" href="https://instagram.com/lojacasadenatal" target="_blank" rel="noreferrer">Acompanhe nosso Instagram <span>↗</span></a></div>
    </div><details class="privacy-disclosure" id="privacidade"><summary>Aviso de Privacidade e LGPD</summary><p>Nome, e-mail, telefone, endereço/CEP e itens são utilizados para processar pedidos. Para novos pedidos, o CPF/CNPJ informado é enviado ao Mercado Pago para processar o Pix; dados bancários não são armazenados pela loja. Pedidos antigos podem continuar vinculados ao PagBank ou ao Mercado Pago. O CEP também é consultado no serviço público ViaCEP. Os dados dos pedidos são mantidos no banco da loja. Para dúvidas sobre pedidos e privacidade, <a href="https://instagram.com/lojacasadenatal" target="_blank" rel="noreferrer">fale com a Casa de Natal pelo Instagram</a>. A loja ainda precisa identificar o controlador dos dados e informar os prazos de retenção e eliminação, além de revisar este aviso para os fornecedores efetivamente contratados.</p></details><div class="footer-bottom"><span>© ${new Date().getFullYear()} Casa de Natal. Todos os direitos reservados.</span><span>Uma loja feita para celebrar ✦</span><button data-action="admin" class="footer-admin">Acesso administrativo</button></div></footer>
    <div id="overlay-root"></div>
    <div id="toast" class="toast" role="status" aria-live="polite"></div>`;
  attachImageFallbacks();
}

function attachImageFallbacks() {
  document.querySelectorAll<HTMLImageElement>(".product-photo img").forEach((image) => {
    image.addEventListener("error", () => image.classList.add("image-failed"), { once: true });
  });
}

function toast(message: string, error = false) {
  const element = document.querySelector<HTMLDivElement>("#toast");
  if (!element) return;
  element.textContent = message;
  element.classList.toggle("toast-error", error);
  element.classList.add("visible");
  window.setTimeout(() => element.classList.remove("visible"), 3200);
}

function showPanel(contents: string, mode = "modal") {
  const root = document.querySelector<HTMLDivElement>("#overlay-root")!;
  root.innerHTML = `<div class="overlay ${mode === "drawer" ? "overlay-drawer" : ""}" data-action="close-overlay"><section class="${mode === "drawer" ? "cart-drawer" : "modal-card"}" role="dialog" aria-modal="true">${contents}</section></div>`;
  document.body.classList.add("has-overlay");
}

function closePanel() {
  if (pixPaymentPollTimer !== undefined) window.clearInterval(pixPaymentPollTimer);
  pixPaymentPollTimer = undefined;
  document.querySelector("#overlay-root")!.innerHTML = "";
  document.body.classList.remove("has-overlay");
}

function openProductGallery(productId: string, selectedIndex = 0) {
  const product = findProduct(productId);
  if (!product) return;
  const discountPercent = product.compareAt && product.compareAt > product.price
    ? Math.round((product.compareAt - product.price) / product.compareAt * 100)
    : 0;
  const images = product.images.length ? product.images : [product.image];
  showPanel(`<div class="product-gallery">
    <div class="modal-heading"><div><span class="eyebrow dark">GALERIA DO PRODUTO</span><h2>${e(product.name)}</h2></div><button class="close-button" data-action="close" aria-label="Fechar">×</button></div>
    <div class="gallery-stage">
      <img id="gallery-main-image" data-index="${Math.max(0, Math.min(selectedIndex, images.length - 1))}" src="${e(safeImage(images[Math.max(0, Math.min(selectedIndex, images.length - 1))]))}" alt="${e(product.name)}"/>
      ${images.length > 1 ? `<button class="gallery-arrow gallery-previous" data-action="gallery-step" data-id="${e(product.id)}" data-delta="-1" aria-label="Foto anterior">‹</button><button class="gallery-arrow gallery-next" data-action="gallery-step" data-id="${e(product.id)}" data-delta="1" aria-label="Próxima foto">›</button><span id="gallery-counter" class="gallery-counter">${Math.max(0, Math.min(selectedIndex, images.length - 1)) + 1} / ${images.length}</span>` : ""}
    </div>
    ${images.length > 1 ? `<div class="gallery-thumbnails">${images.map((image, index) => `<button class="gallery-thumbnail ${index === selectedIndex ? "selected" : ""}" data-action="gallery-image" data-id="${e(product.id)}" data-index="${index}" aria-label="Ver foto ${index + 1}"><img src="${e(safeImage(image))}" alt=""/></button>`).join("")}</div>` : ""}
    <p class="gallery-description">${e(product.description)}</p>
    <div class="gallery-purchase"><div class="gallery-price">${product.compareAt && product.compareAt > product.price ? `<span class="old-price">${formatMoney(product.compareAt)}</span>` : ""}<strong class="price">${formatMoney(product.price)}</strong>${discountPercent ? `<span class="discount-label">−${discountPercent}%</span>` : ""}</div><button class="button button-primary" data-action="add" data-id="${e(product.id)}" ${product.stock < 1 ? "disabled" : ""}>${product.stock < 1 ? "Esgotado" : "Adicionar ao carrinho"}</button></div>
  </div>`);
}

function selectGalleryImage(productId: string, index: number) {
  const product = findProduct(productId);
  const image = document.querySelector<HTMLImageElement>("#gallery-main-image");
  if (!product || !image) return;
  const images = product.images.length ? product.images : [product.image];
  const selectedIndex = (index + images.length) % images.length;
  image.src = safeImage(images[selectedIndex]);
  image.dataset.index = String(selectedIndex);
  const counter = document.querySelector<HTMLElement>("#gallery-counter");
  if (counter) counter.textContent = `${selectedIndex + 1} / ${images.length}`;
  document.querySelectorAll<HTMLButtonElement>(".gallery-thumbnail").forEach((button) => {
    button.classList.toggle("selected", Number(button.dataset.index) === selectedIndex);
  });
}

function openCart() {
  const lines = state.cart.map((line) => ({ product: findProduct(line.id), line })).filter((item) => item.product);
  const subtotal = cartSubtotal();
  showPanel(`<div class="drawer-header"><div><span class="eyebrow dark">SUA SELEÇÃO</span><h2>Sacola <span>(${cartCount()})</span></h2></div><button class="close-button" data-action="close" aria-label="Fechar">×</button></div>
    ${lines.length ? `<div class="free-shipping-note">✦ Frete grátis em todos os pedidos durante a Promoção de Natal.</div>` : ""}
    ${lines.length ? `<div class="cart-lines">${lines.map(({ product, line }) => `<div class="cart-line"><img src="${e(safeImage(product!.image))}" alt="" /><div class="cart-line-info"><b>${e(product!.name)}</b><span>${formatMoney(product!.price)} cada</span><strong class="cart-line-subtotal">${formatMoney(product!.price * line.quantity)} no item</strong><div class="quantity-control"><button data-action="quantity" data-id="${e(product!.id)}" data-delta="-1" aria-label="Diminuir ${e(product!.name)}" ${line.quantity <= 1 ? "disabled" : ""}>−</button><span>${line.quantity}</span><button data-action="quantity" data-id="${e(product!.id)}" data-delta="1" aria-label="Aumentar ${e(product!.name)}" ${line.quantity >= product!.stock ? "disabled" : ""}>+</button></div></div><button class="remove-button" data-action="remove" data-id="${e(product!.id)}" aria-label="Remover ${e(product!.name)}">×</button></div>`).join("")}</div>
    <div class="cart-summary"><div><span>Subtotal</span><b>${formatMoney(subtotal)}</b></div><div><span>Frete (Promoção de Natal)</span><b>Grátis</b></div><p>Frete grátis para todo o Brasil.</p><button class="button button-primary full-button" data-action="checkout">Continuar para entrega <span>→</span></button><div class="secure-note">${state.paymentConfigured ? "✧ Pagamento seguro pelo Mercado Pago" : `✧ ${e(state.paymentConfigurationMessage || "Configure o acesso ao Mercado Pago.")}`}</div></div>` :  `<div class="cart-empty"><span>♧</span><h3>Sua sacola está esperando magia</h3><p>Escolha seus favoritos para começar a preparar o Natal.</p><button class="button button-primary" data-action="close">Explorar a loja</button></div>`}`, "drawer");
}

function openCheckout() {
  if (!state.cart.length) return;
  checkoutKeyForCurrentCart();
  state.shippingOptions = FREE_SHIPPING_OPTIONS;
  state.selectedShipping = 0;
  state.couponCode = "";
  state.couponPercent = 0;
  lastCepLookup = "";
  closePanel();
  const subtotal = cartSubtotal();
  showPanel(`<div class="modal-heading"><div><span class="eyebrow dark">QUASE LÁ</span><h2>Finalizar pedido</h2></div><button class="close-button" data-action="close" aria-label="Fechar">×</button></div>
    <div class="checkout-disclaimer">${state.paymentConfigured ? "Pague com <b>Pix dentro da Casa de Natal</b>. O QR Code será gerado pelo Mercado Pago para este pedido." : `O checkout está indisponível: ${e(state.paymentConfigurationMessage || "configure o acesso ao Mercado Pago.")} Nenhum pedido ou pagamento será criado.`} Aproveite o frete grátis de Natal!</div>
    <form id="checkout-form" class="checkout-form">
      <h3>Seus dados</h3><p class="required-fields-note">Campos marcados com * são obrigatórios. Celular e complemento são opcionais.</p><div class="form-grid"><label>Nome completo *<input name="name" autocomplete="name" required maxlength="120"/></label><label>E-mail *<input name="email" type="email" autocomplete="email" required maxlength="160"/></label><label>CPF ou CNPJ *<input name="taxId" inputmode="numeric" autocomplete="off" required minlength="11" maxlength="14" pattern="\\d{11}|\\d{14}" placeholder="Somente números"/></label><label>Celular (opcional)<input name="phone" type="tel" autocomplete="tel" maxlength="30" placeholder="(11) 99999-9999"/></label><label>CEP *<input name="cep" inputmode="numeric" autocomplete="postal-code" maxlength="9" placeholder="00000-000" required/><small id="cep-status" class="field-hint">Digite seu CEP para preencher o endereço automaticamente.</small></label>
      <label class="span-two">Endereço *<input name="street" autocomplete="street-address" required maxlength="120"/></label><label>Número *<input name="number" required maxlength="20"/></label><label>Complemento (opcional)<input name="complement" maxlength="80"/></label><label>Bairro *<input name="district" required maxlength="100"/></label><label>Cidade *<input name="city" autocomplete="address-level2" required maxlength="100"/></label><label>Estado (UF) *<input name="state" autocomplete="address-level1" required minlength="2" maxlength="2"/></label></div>
      <div id="shipping-options" class="shipping-options">${shippingOptionsMarkup()}</div>
      <h3>Pagamento seguro</h3><div class="payment-provider-note"><span>✦</span><p><b>Pix via Mercado Pago</b><small>QR Code dinâmico e código copia e cola exclusivos para este pedido. O pagamento é confirmado automaticamente pelo Mercado Pago.</small></p></div>
      <div class="coupon-box"><label for="coupon-code">Cupom de desconto</label><div><input id="coupon-code" value="${e(state.couponCode)}" placeholder="Digite seu cupom" autocomplete="off"/><button type="button" class="outline-button" data-action="apply-coupon">Aplicar</button></div><p id="coupon-message" class="field-hint">Use <b>NATAL2026</b> e ganhe 20% de desconto.</p></div>
      <div class="checkout-total"><span>Produtos</span><b>${formatMoney(subtotal)}</b><span id="discount-label">${state.couponCode ? `Cupom ${e(state.couponCode)}` : "Desconto"}</span><b id="checkout-discount">-${formatMoney(0)}</b><span>Frete (Promoção de Natal)</span><b id="checkout-shipping">Grátis</b><strong>Total estimado</strong><strong id="checkout-total">${formatMoney(subtotal)}</strong></div>
      <details class="checkout-privacy"><summary>Como usamos seus dados</summary><p>Usamos nome, contato, endereço e itens do pedido para atendimento e entrega. O CPF/CNPJ é enviado ao Mercado Pago para processar o pagamento Pix e não é armazenado pela loja. O CEP informado é consultado no serviço público ViaCEP. Dados de pagamento são processados pelo Mercado Pago, sem armazenamento pela loja. Antes da operação comercial, a loja precisa definir seu canal de privacidade, prazos de retenção e política completa.</p></details>
      <label class="privacy-ack"><input type="checkbox" name="privacyAcknowledged" value="true" required/><span>* Li o aviso de privacidade e estou ciente do uso dos meus dados para processar este pedido.</span></label>
      <button class="button button-primary full-button" type="submit" ${state.paymentConfigured ? "" : "disabled"}>${state.paymentConfigured ? "Continuar para pagar" : "Configuração de teste pendente"} <span>→</span></button>
    </form>`);
}

function shippingOptionsMarkup() {
  return `<p class="shipping-hint">Frete grátis nesta promoção. O prazo depende do destino; <a href="https://instagram.com/lojacasadenatal" target="_blank" rel="noreferrer">consulte o atendimento</a> para confirmar a previsão.</p>${state.shippingOptions.map((option, index) => `<label class="shipping-option"><input type="radio" name="shipping" value="${index}" ${index === state.selectedShipping ? "checked" : ""}/><span><b>${e(option.name)}</b><small>${e(option.days)}</small></span><strong>Grátis</strong></label>`).join("")}`;
}

async function fillAddressFromCep(cep: string) {
  const status = document.querySelector<HTMLElement>("#cep-status");
  try {
    const response = await fetch(`https://viacep.com.br/ws/${cep}/json/`, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error("Não foi possível consultar o CEP.");
    const address = await response.json() as { erro?: boolean; logradouro?: string; complemento?: string; bairro?: string; localidade?: string; uf?: string };
    const form = document.querySelector<HTMLFormElement>("#checkout-form");
    const currentCep = form?.querySelector<HTMLInputElement>('[name="cep"]')?.value.replace(/\D/g, "");
    if (currentCep !== cep) return;
    if (address.erro) throw new Error("CEP não encontrado. Confira ou preencha o endereço manualmente.");
    const fields: Record<string, string | undefined> = {
      street: address.logradouro,
      complement: address.complemento,
      district: address.bairro,
      city: address.localidade,
      state: address.uf
    };
    for (const [name, value] of Object.entries(fields)) {
      const input = form?.querySelector<HTMLInputElement>(`[name="${name}"]`);
      if (input && value) input.value = value;
    }
    if (status) status.textContent = "Endereço preenchido pelo CEP. Confira e informe o número.";
  } catch (error) {
    const form = document.querySelector<HTMLFormElement>("#checkout-form");
    const currentCep = form?.querySelector<HTMLInputElement>('[name="cep"]')?.value.replace(/\D/g, "");
    if (currentCep === cep && status) {
      status.textContent = error instanceof Error ? `${error.message} Você pode preencher o endereço manualmente.` : "Falha na consulta. Preencha o endereço manualmente.";
      status.classList.add("field-hint-error");
    }
  }
}

async function openAdmin() {
  const session = await api<{ authenticated: boolean; setupRequired: boolean }>("/api/admin/session");
  state.adminAuthenticated = session.authenticated;
  state.adminSetupRequired = session.setupRequired;
  if (session.authenticated) {
    state.adminData = await api<AdminData>("/api/admin/data");
    renderAdmin();
    return;
  }
  showPanel(`<div class="modal-heading"><div><span class="eyebrow dark">CASA DE NATAL</span><h2>${session.setupRequired ? "Configurar administração" : "Acesso administrativo"}</h2></div><button class="close-button" data-action="close" aria-label="Fechar">×</button></div>
    <p class="admin-intro">${session.setupRequired ? "Crie a primeira conta de administração. Use uma senha forte, com pelo menos 12 caracteres." : "Entre para gerenciar produtos, pedidos e clientes."}</p>
    <form id="admin-login-form" class="stack-form"><label>E-mail<input name="email" type="email" autocomplete="username" required/></label><label>Senha<input name="password" type="password" autocomplete="${session.setupRequired ? "new-password" : "current-password"}" minlength="${session.setupRequired ? "12" : "1"}" maxlength="128" required/></label>
    ${session.setupRequired ? `<p class="privacy-note">A senha é armazenada como hash seguro no servidor. A conta fica protegida por sessão HttpOnly.</p>` : ""}
    <button class="button button-primary full-button" type="submit">${session.setupRequired ? "Criar acesso seguro" : "Entrar"}</button></form>`);
}

function renderAdmin() {
  if (!state.adminData) return;
  const data = state.adminData;
  const content = state.adminTab === "products" ? adminProductsMarkup(data.products) :
    state.adminTab === "orders" ? adminOrdersMarkup(data.orders) : adminCustomersMarkup(data.customers);
  showPanel(`<div class="admin-header"><div><span class="eyebrow dark">CASA DE NATAL</span><h2>Painel da loja</h2></div><div><button class="outline-button" data-action="admin-logout">Sair</button><button class="close-button" data-action="close" aria-label="Fechar">×</button></div></div>
    <div class="admin-nav"><button data-action="admin-tab" data-tab="products" class="${state.adminTab === "products" ? "active" : ""}">Produtos</button><button data-action="admin-tab" data-tab="orders" class="${state.adminTab === "orders" ? "active" : ""}">Pedidos <span>${data.orders.length}</span></button><button data-action="admin-tab" data-tab="customers" class="${state.adminTab === "customers" ? "active" : ""}">Clientes <span>${data.customers.length}</span></button></div>
    ${content}`);
}

function adminProductsMarkup(products: Product[]) {
  const edit = state.editingProduct;
  return `<div class="admin-content"><div class="admin-section-heading"><div><h3>Catálogo</h3><p>${products.length} produtos cadastrados</p></div><button class="button button-primary" data-action="new-product">+ Novo produto</button></div>
    ${edit ? `<form id="product-form" class="product-admin-form"><input type="hidden" name="id" value="${e(edit.id)}"/><label>Nome<input name="name" required maxlength="100" value="${e(edit.name)}"/></label><label>Categoria<select name="category" required>${state.categories.map((category) => `<option ${edit.category === category ? "selected" : ""}>${e(category)}</option>`).join("")}</select></label><label>Preço (R$)<input name="price" type="text" inputmode="decimal" autocomplete="off" required value="${formatPriceInput(edit.price)}"/></label><label>Preço anterior (R$)<input name="compareAt" type="text" inputmode="decimal" autocomplete="off" value="${formatPriceInput(edit.compareAt)}"/></label><label>Estoque<input name="stock" type="number" min="0" step="1" required value="${edit.stock}"/></label><label>Selo<input name="badge" maxlength="30" value="${e(edit.badge)}"/></label><label class="span-two">Descrição<input name="description" required maxlength="500" value="${e(edit.description)}"/></label><label class="span-two">Fotos (uma URL segura por linha)<textarea name="images" rows="4" required>${e((edit.images.length ? edit.images : [edit.image]).join("\n"))}</textarea></label><div class="admin-form-actions"><button type="button" class="outline-button" data-action="cancel-product">Cancelar</button><button class="button button-primary" type="submit">Salvar produto</button></div></form>` : ""}
    <div class="admin-product-list">${products.map((product) => `<article class="admin-product-row"><img src="${e(safeImage(product.image))}" alt=""/><div><b>${e(product.name)}</b><small>${e(product.category)}</small></div><span>${formatMoney(product.price)}</span><span class="${product.stock < 4 ? "low-stock" : ""}">${product.stock} un.</span><button class="outline-button" data-action="edit-product" data-id="${e(product.id)}">Editar</button></article>`).join("") || `<p class="empty-state">Nenhum produto cadastrado.</p>`}</div></div>`;
}

function paymentStatusLabel(status = "pending") {
  const labels: Record<string, string> = {
    pending: "Aguardando pagamento",
    approved: "Aprovado",
    authorized: "Autorizado",
    in_process: "Em processamento",
    in_mediation: "Em análise",
    rejected: "Recusado",
    cancelled: "Cancelado",
    expired: "Expirado",
    refunded: "Estornado",
    charged_back: "Contestado"
  };
  return labels[status] || "Status desconhecido";
}

function showPixPayment(order: { id: string; total: number }, pix: { qrCode: string; qrCodeBase64: string; expiresAt: string }) {
  const expiresAt = new Date(pix.expiresAt);
  showPanel(`<div class="modal-heading"><div><span class="eyebrow dark">PAGAMENTO PIX</span><h2>Finalize seu pedido</h2></div><button class="close-button" data-action="close" aria-label="Fechar">×</button></div>
    <div class="pix-payment">
      <p class="pix-payment-instructions">Escaneie o QR Code com o aplicativo do seu banco ou copie o código Pix abaixo. A aprovação pode levar alguns instantes.</p>
      <img class="pix-qr-image" src="data:image/png;base64,${e(pix.qrCodeBase64)}" alt="QR Code Pix do pedido ${e(order.id)}"/>
      <div class="checkout-total"><span>Pedido</span><b>${e(order.id)}</b><strong>Valor exato</strong><strong>${formatMoney(order.total)}</strong></div>
      <label class="pix-copy-label" for="pix-copy-code">Pix copia e cola</label>
      <textarea id="pix-copy-code" class="pix-copy-code" readonly>${e(pix.qrCode)}</textarea>
      <button class="outline-button pix-copy-button" data-action="pix-copy">Copiar código Pix</button>
      <p class="pix-expiration">Válido até ${e(Number.isNaN(expiresAt.getTime()) ? `o vencimento informado pelo Mercado Pago` : expiresAt.toLocaleString("pt-BR"))}.</p>
      <p id="pix-payment-status" class="payment-status" role="status" aria-live="polite"><b>Aguardando pagamento.</b> Esta tela será atualizada automaticamente.</p>
    </div>
    <button class="button button-primary full-button" data-action="pix-check" data-order-id="${e(order.id)}">Verificar pagamento</button>`);
  pixPaymentPollTimer = window.setInterval(() => void refreshPixPayment(order.id), 5000);
}

async function showPixPaymentResult(orderId: string, paymentStatus: string, total: number, provider = "mercadopago") {
  if (pixPaymentPollTimer !== undefined) window.clearInterval(pixPaymentPollTimer);
  pixPaymentPollTimer = undefined;
  const approved = paymentStatus === "approved";
  const failed = ["rejected", "cancelled", "expired"].includes(paymentStatus);
  const title = approved ? "Pagamento aprovado!" : paymentStatus === "rejected" ? "Pagamento recusado" :
    paymentStatus === "expired" ? "Cobrança Pix expirada" : paymentStatus === "cancelled" ? "Pagamento cancelado" :
      paymentStatus === "refunded" ? "Pagamento estornado" : paymentStatus === "charged_back" ? "Pagamento contestado" :
        "Pagamento em atualização";
  const providerName = provider === "pagbank" ? "PagBank" : "Mercado Pago";
  const message = approved
    ? `O ${providerName} confirmou o pagamento. O pedido já pode ser preparado.`
    : paymentStatus === "rejected"
      ? `O ${providerName} recusou este pagamento. Nenhuma aprovação foi registrada.`
      : paymentStatus === "expired"
        ? "O prazo desta cobrança terminou. Inicie um novo pedido para gerar outra cobrança Pix."
        : paymentStatus === "cancelled"
          ? `Este pagamento foi cancelado no ${providerName}.`
          : paymentStatus === "refunded"
            ? `O ${providerName} registrou o estorno deste pagamento.`
            : paymentStatus === "charged_back"
              ? `O ${providerName} registrou uma contestação deste pagamento.`
          : `O ${providerName} ainda não confirmou a aprovação.`;
  if (approved) {
    try {
      const data = await api<StoreData>("/api/store");
      state.products = data.products;
      render();
    } catch (error) {
      console.error("Não foi possível atualizar o catálogo após a aprovação do Pix.", error);
    }
  }
  showPanel(`<div class="order-confirmation"><span class="confirmation-icon">${approved ? "✦" : "◷"}</span><span class="eyebrow dark">${approved ? "PAGAMENTO CONFIRMADO" : failed ? "PAGAMENTO NÃO APROVADO" : "STATUS DO PAGAMENTO"}</span><h2>${title}</h2><p>Pedido <b>${e(orderId)}</b></p><div class="checkout-total"><span>Status</span><b>${e(paymentStatusLabel(paymentStatus))}</b><strong>Total</strong><strong>${formatMoney(total)}</strong></div><div class="checkout-disclaimer">${message}</div><button class="button button-primary" data-action="close">Voltar à loja</button></div>`);
}

async function refreshPixPayment(orderId: string) {
  const statusElement = document.querySelector<HTMLElement>("#pix-payment-status");
  try {
    const result = await api<{ orderId: string; paymentStatus: string; total: number; provider: string }>(`/api/orders/${encodeURIComponent(orderId)}/payment`);
    if (["approved", "rejected", "cancelled", "expired", "refunded", "charged_back"].includes(result.paymentStatus)) {
      await showPixPaymentResult(result.orderId, result.paymentStatus, result.total, result.provider);
      return;
    }
    if (statusElement) {
      statusElement.innerHTML = `<b>${e(paymentStatusLabel(result.paymentStatus))}.</b> Esta tela será atualizada automaticamente.`;
    }
  } catch (error) {
    if (statusElement) statusElement.textContent = error instanceof Error ? error.message : "Não foi possível consultar o pagamento.";
  }
}

async function showMercadoPagoReturn(orderId: string, paymentId: string) {
  const validOrderId = /^CN-[A-Z0-9-]{8,40}$/.test(orderId);
  const validPaymentId = /^\d+$/.test(paymentId);
  if (!validOrderId || !validPaymentId) {
    showPanel(`<div class="order-confirmation"><span class="confirmation-icon">✦</span><h2>Pagamento não confirmado</h2><p>Volte à loja e consulte o status do pedido no Mercado Pago.</p><button class="button button-primary" data-action="close">Voltar à loja</button></div>`);
    return;
  }

  try {
    const query = new URLSearchParams({ external_reference: orderId, payment_id: paymentId });
    const result = await api<{ orderId: string; paymentStatus: string; total: number }>(`/api/payments/return?${query}`);
    const approved = result.paymentStatus === "approved";
    const failed = ["rejected", "cancelled"].includes(result.paymentStatus);
    const title = approved ? "Pagamento aprovado!" : result.paymentStatus === "rejected" ? "Pagamento recusado" :
      result.paymentStatus === "cancelled" ? "Pagamento cancelado" : "Pagamento em atualização";
    const message = approved
      ? "O Mercado Pago confirmou o pagamento. O pedido já pode ser preparado."
      : result.paymentStatus === "rejected"
        ? "O Mercado Pago recusou este pagamento. Nenhuma aprovação foi registrada."
        : result.paymentStatus === "cancelled"
          ? "Este pagamento foi cancelado no Mercado Pago."
          : "O Mercado Pago ainda não confirmou a aprovação. Verifique novamente em instantes.";
    state.cart = [];
    localStorage.removeItem("casa-cart");
    clearCheckoutAttempt();
    const data = await api<StoreData>("/api/store");
    state.products = data.products;
    render();
    showPanel(`<div class="order-confirmation"><span class="confirmation-icon">${approved ? "✦" : "◷"}</span><span class="eyebrow dark">${approved ? "PAGAMENTO CONFIRMADO" : failed ? "PAGAMENTO NÃO APROVADO" : "STATUS DO PAGAMENTO"}</span><h2>${title}</h2><p>Pedido <b>${e(result.orderId)}</b></p><div class="checkout-total"><span>Status</span><b>${e(paymentStatusLabel(result.paymentStatus))}</b><strong>Total</strong><strong>${formatMoney(result.total)}</strong></div><div class="checkout-disclaimer">${message}</div>${!approved && !failed ? `<button class="outline-button" data-action="payment-check" data-order-id="${e(orderId)}" data-payment-id="${e(paymentId)}">Verificar novamente</button>` : ""} <button class="button button-primary" data-action="close">Voltar à loja</button></div>`);
  } catch (error) {
    showPanel(`<div class="order-confirmation"><span class="confirmation-icon">◷</span><h2>Confirmação pendente</h2><p>${e(error instanceof Error ? error.message : "Não foi possível consultar o Mercado Pago.")}</p><button class="outline-button" data-action="payment-check" data-order-id="${e(orderId)}" data-payment-id="${e(paymentId)}">Tentar novamente</button> <button class="button button-primary" data-action="close">Voltar à loja</button></div>`);
  }
}

function adminOrdersMarkup(orders: Order[]) {
  const statuses = ["Aguardando pagamento", "Em separação", "Enviado", "Entregue", "Cancelado"];
  return `<div class="admin-content"><div class="admin-section-heading"><div><h3>Pedidos</h3><p>Consulte e atualize o andamento das vendas.</p></div></div>
    ${orders.length ? `<div class="admin-order-list">${orders.map((order) => `<article class="admin-order"><div class="order-heading"><b>${e(order.id)}</b><span>${new Date(order.createdAt).toLocaleDateString("pt-BR")}</span><strong>${formatMoney(order.total)}</strong></div><p>${e(order.customer.name)} · ${e(order.customer.email)} · ${e(order.payment)}</p><p class="payment-status">Pagamento: <b>${e(paymentStatusLabel(order.paymentStatus))}</b></p><p>${order.items.map((item) => `${item.quantity}× ${e(item.name)}`).join(", ")}</p><p>Subtotal ${formatMoney(order.subtotal)} · ${order.couponCode ? `Cupom ${e(order.couponCode)}: −${formatMoney(order.discount)}` : "Sem cupom"} · Frete grátis</p><label>Status<select data-action="order-status" data-id="${e(order.id)}">${statuses.map((status) => `<option ${order.status === status ? "selected" : ""} ${status !== "Aguardando pagamento" && order.paymentStatus !== "approved" ? "disabled" : ""} ${status === "Cancelado" && order.paymentStatus === "approved" ? "disabled" : ""}>${e(status)}</option>`).join("")}</select></label><div class="tracking-edit"><input id="tracking-${e(order.id)}" value="${e(order.trackingCode || "")}" placeholder="Código de rastreamento (opcional)" aria-label="Código de rastreamento"/><button class="outline-button" data-action="tracking-save" data-id="${e(order.id)}">Salvar rastreio</button></div></article>`).join("")}</div>` : `<p class="empty-state">Ainda não há pedidos.</p>`}</div>`;
}

function adminCustomersMarkup(customers: Customer[]) {
  return `<div class="admin-content"><div class="admin-section-heading"><div><h3>Clientes</h3><p>Dados recebidos nos pedidos cadastrados.</p></div></div>${customers.length ? `<div class="admin-product-list">${customers.map((customer) => `<article class="customer-row"><b>${e(customer.name)}</b><span>${e(customer.email)}</span><span>${e(customer.phone || "Sem telefone")}</span></article>`).join("")}</div>` : `<p class="empty-state">Os clientes aparecerão depois do primeiro pedido.</p>`}</div>`;
}

async function refreshAdmin() {
  state.adminData = await api<AdminData>("/api/admin/data");
  renderAdmin();
}

app.addEventListener("click", async (event) => {
  const target = event.target as HTMLElement;
  const actionElement = target.closest<HTMLElement>("[data-action]");
  if (!actionElement) return;
  const action = actionElement.dataset.action;
  const id = actionElement.dataset.id;
  if (action === "close-overlay" && target.closest(".modal-card, .cart-drawer")) return;
  try {
    if (action === "home") { event.preventDefault(); window.scrollTo({ top: 0, behavior: "smooth" }); }
    if (action === "add" || action === "quick-add") {
      const product = findProduct(id || "");
      if (!product || product.stock < 1) return toast("Este produto está indisponível.", true);
      const line = state.cart.find((item) => item.id === product.id);
      if (line && line.quantity >= product.stock) return toast("Você já adicionou todo o estoque disponível.", true);
      if (line) line.quantity++; else state.cart.push({ id: product.id, quantity: 1 });
      persistCart(); toast("Adicionado à sua sacola ✦");
    }
    if (action === "product-gallery") openProductGallery(id || "");
    if (action === "gallery-image") selectGalleryImage(id || "", Number(actionElement.dataset.index));
    if (action === "gallery-step") {
      const currentIndex = Number(document.querySelector<HTMLImageElement>("#gallery-main-image")?.dataset.index || 0);
      selectGalleryImage(id || "", currentIndex + Number(actionElement.dataset.delta || 0));
    }
    if (action === "cart") openCart();
    if (action === "close" || action === "close-overlay") closePanel();
    if (action === "remove") { state.cart = state.cart.filter((line) => line.id !== id); persistCart(); openCart(); }
    if (action === "quantity") {
      const line = state.cart.find((item) => item.id === id);
      const product = findProduct(id || "");
      if (!line || !product) return;
      const next = line.quantity + Number(actionElement.dataset.delta);
      if (next < 1) state.cart = state.cart.filter((item) => item.id !== id);
      else if (next <= product.stock) line.quantity = next;
      else toast("Quantidade maior que o estoque disponível.", true);
      persistCart(); openCart();
    }
    if (action === "checkout") openCheckout();
    if (action === "payment-check") {
      await showMercadoPagoReturn(actionElement.dataset.orderId || "", actionElement.dataset.paymentId || "");
    }
    if (action === "pix-check") {
      await refreshPixPayment(actionElement.dataset.orderId || "");
    }
    if (action === "pix-copy") {
      const code = document.querySelector<HTMLTextAreaElement>("#pix-copy-code")?.value;
      if (!code) return toast("O código Pix não está disponível.", true);
      if (!navigator.clipboard?.writeText) return toast("Seu navegador não permite copiar automaticamente o código Pix.", true);
      await navigator.clipboard.writeText(code);
      toast("Código Pix copiado.");
    }
    if (action === "category") {
      state.activeCategory = actionElement.dataset.category || "Todos";
      render();
      document.querySelector("#colecao")?.scrollIntoView({ behavior: "smooth" });
    }
    if (action === "admin") await openAdmin();
    if (action === "admin-tab") {
      state.adminTab = actionElement.dataset.tab as typeof state.adminTab;
      state.editingProduct = null;
      renderAdmin();
    }
    if (action === "new-product") {
      state.editingProduct = { id: "", name: "", category: state.categories[0], description: "", price: 0, compareAt: null, stock: 0, image: "", images: [], active: true, badge: "" };
      renderAdmin();
    }
    if (action === "edit-product") {
      const product = state.adminData?.products.find((item) => item.id === id);
      if (product) { state.editingProduct = { ...product }; renderAdmin(); }
    }
    if (action === "cancel-product") { state.editingProduct = null; renderAdmin(); }
    if (action === "admin-logout") {
      await api("/api/admin/logout", { method: "POST", body: "{}" });
      state.adminAuthenticated = false; state.adminData = null; closePanel(); toast("Sessão encerrada.");
    }
    if (action === "tracking-save" && id) {
      const trackingCode = document.querySelector<HTMLInputElement>(`#tracking-${CSS.escape(id)}`)?.value || "";
      const order = state.adminData?.orders.find((item) => item.id === id);
      if (order) await api(`/api/admin/orders/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ status: order.status, trackingCode }) });
      await refreshAdmin();
      toast("Rastreamento atualizado.");
    }
    if (action === "apply-coupon") {
      const input = document.querySelector<HTMLInputElement>("#coupon-code");
      const code = input?.value.trim().toUpperCase() || "";
      if (!code) return toast("Digite um cupom para aplicar.", true);
      const result = await api<{ valid: boolean; code: string; percent: number }>("/api/coupons/validate", {
        method: "POST",
        body: JSON.stringify({ code })
      });
      state.couponCode = result.code;
      state.couponPercent = result.percent;
      const message = document.querySelector<HTMLElement>("#coupon-message");
      if (message) {
        message.textContent = `Cupom ${result.code} aplicado: ${result.percent}% de desconto.`;
        message.classList.remove("field-hint-error");
      }
      updateCheckoutTotal();
      toast(`Cupom aplicado: ${result.percent}% de desconto!`);
    }
  } catch (error) {
    toast(error instanceof Error ? error.message : "Não foi possível concluir a solicitação.", true);
  }
});

app.addEventListener("change", async (event) => {
  const target = event.target as HTMLInputElement | HTMLSelectElement;
  if (target.id === "category-select") {
    state.activeCategory = target.value;
    render();
  }
  if (target.name === "shipping") {
    state.selectedShipping = Number(target.value);
    updateCheckoutTotal();
  }
  if (target.dataset.action === "order-status" && target.dataset.id) {
    try {
      const order = state.adminData?.orders.find((item) => item.id === target.dataset.id);
      await api(`/api/admin/orders/${encodeURIComponent(target.dataset.id)}`, { method: "PATCH", body: JSON.stringify({ status: target.value, trackingCode: order?.trackingCode || "" }) });
      state.products = (await api<StoreData>("/api/store")).products;
      state.adminData = await api<AdminData>("/api/admin/data");
      render();
      renderAdmin();
      toast("Status do pedido atualizado.");
    } catch (error) {
      toast(error instanceof Error ? error.message : "Não foi possível atualizar o pedido.", true);
      await refreshAdmin();
    }
  }
});

app.addEventListener("input", (event) => {
  const target = event.target as HTMLInputElement;
  if (target.id === "search-input") {
    state.search = target.value;
    const cursor = target.selectionStart;
    render();
    const replacement = document.querySelector<HTMLInputElement>("#search-input");
    replacement?.focus();
    replacement?.setSelectionRange(cursor, cursor);
  }
  if (target.name === "cep" && target.form?.id === "checkout-form") {
    const digits = target.value.replace(/\D/g, "").slice(0, 8);
    target.value = digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits;
    const status = document.querySelector<HTMLElement>("#cep-status");
    if (digits.length !== 8) {
      lastCepLookup = "";
      if (cepLookupTimer) window.clearTimeout(cepLookupTimer);
      if (status) {
        status.textContent = "Digite seu CEP para preencher o endereço automaticamente.";
        status.classList.remove("field-hint-error");
      }
    } else if (digits !== lastCepLookup) {
      lastCepLookup = digits;
      if (cepLookupTimer) window.clearTimeout(cepLookupTimer);
      if (status) {
        status.textContent = "Consultando CEP…";
        status.classList.remove("field-hint-error");
      }
      cepLookupTimer = window.setTimeout(() => void fillAddressFromCep(digits), 350);
    }
  }
  if (target.name === "state" && target.form?.id === "checkout-form") {
    target.value = target.value.toUpperCase();
  }
  if (target.name === "taxId" && target.form?.id === "checkout-form") {
    target.value = target.value.replace(/\D/g, "").slice(0, 14);
  }
  if (target.id === "coupon-code" && target.value.trim().toUpperCase() !== state.couponCode) {
    state.couponCode = "";
    state.couponPercent = 0;
    const message = document.querySelector<HTMLElement>("#coupon-message");
    if (message) {
      message.textContent = "Use NATAL2026 e ganhe 20% de desconto.";
      message.classList.remove("field-hint-error");
    }
    updateCheckoutTotal();
  }
});

app.addEventListener("keydown", (event) => {
  const target = event.target as HTMLInputElement;
  if (target.id === "coupon-code" && event.key === "Enter") {
    event.preventDefault();
    document.querySelector<HTMLButtonElement>('[data-action="apply-coupon"]')?.click();
  }
});

function updateCheckoutTotal() {
  const subtotal = cartSubtotal();
  const discount = Math.round(subtotal * state.couponPercent) / 100;
  const discountLabel = document.querySelector("#discount-label");
  const discountValue = document.querySelector("#checkout-discount");
  const total = document.querySelector("#checkout-total");
  if (discountLabel) discountLabel.textContent = state.couponCode ? `Cupom ${state.couponCode}` : "Desconto";
  if (discountValue) discountValue.textContent = discount > 0 ? `−${formatMoney(discount)}` : formatMoney(0);
  if (total) total.textContent = formatMoney(subtotal - discount);
}

app.addEventListener("invalid", (event) => {
  const target = event.target as HTMLInputElement;
  if (target.form?.getAttribute("id") === "product-form") {
    toast("Preencha todos os campos obrigatórios do produto antes de salvar.", true);
  }
}, true);

app.addEventListener("submit", async (event) => {
  const form = event.target as HTMLFormElement;
  const formId = form.getAttribute("id");
  event.preventDefault();
  try {
    if (formId === "admin-login-form") {
      const body = Object.fromEntries(new FormData(form).entries());
      await api(state.adminSetupRequired ? "/api/admin/setup" : "/api/admin/login", { method: "POST", body: JSON.stringify(body) });
      state.adminAuthenticated = true;
      state.adminData = await api<AdminData>("/api/admin/data");
      state.adminTab = "products";
      toast("Acesso autorizado.");
      renderAdmin();
    }
    if (formId === "product-form") {
      if (submittingProductForms.has(form)) return;
      submittingProductForms.add(form);
      const submitButton = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (submitButton) submitButton.disabled = true;
      form.setAttribute("aria-busy", "true");
      try {
        const values = Object.fromEntries(new FormData(form).entries());
        const price = parsePriceInput(values.price);
        const compareAt = String(values.compareAt || "").trim() ? parsePriceInput(values.compareAt) : null;
        if (price === null || (String(values.compareAt || "").trim() && compareAt === null)) {
          toast("Informe preços válidos. Use vírgula ou ponto para os centavos.", true);
          return;
        }
        const images = String(values.images || "").split(/\r?\n/).map((image) => image.trim()).filter(Boolean);
        const product = { ...values, id: String(values.id || ""), image: images[0] || "", images, active: true, price, compareAt, stock: Number(values.stock) };
        const saved = await api<{ product: Product }>("/api/admin/products", { method: "POST", body: JSON.stringify(product) });
        if (Math.round(saved.product.price * 100) !== Math.round(price * 100)) {
          throw new Error("O servidor não confirmou o preço informado. Tente novamente.");
        }
        product.id = saved.product.id;
        const [store, adminData] = await Promise.all([
          api<StoreData>("/api/store"),
          api<AdminData>("/api/admin/data")
        ]);
        const refreshedProduct = adminData.products.find((item) => item.id === product.id);
        if (!refreshedProduct || Math.round(refreshedProduct.price * 100) !== Math.round(price * 100)) {
          throw new Error("O preço não foi confirmado ao atualizar o catálogo. Tente novamente.");
        }
        state.products = store.products;
        state.adminData = adminData;
        state.editingProduct = null;
        render();
        renderAdmin();
        toast("Produto salvo.");
      } finally {
        submittingProductForms.delete(form);
        form.removeAttribute("aria-busy");
        if (submitButton?.isConnected) submitButton.disabled = false;
      }
    }
    if (formId === "checkout-form") {
      const values = Object.fromEntries(new FormData(form).entries());
      const shipping = state.shippingOptions[state.selectedShipping];
      const submitButton = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (submitButton?.disabled) return;
      if (submitButton) submitButton.disabled = true;
      try {
        const result = await api<{
          order: { id: string; status: string; paymentStatus: string; subtotal: number; discount: number; shipping: number; total: number; couponCode: string | null; provider: string };
          pix: { qrCode: string; qrCodeBase64: string; expiresAt: string } | null;
        }>("/api/orders", {
          method: "POST",
          body: JSON.stringify({
            customer: { name: values.name, email: values.email, phone: values.phone, taxId: values.taxId },
            address: { cep: values.cep, street: values.street, number: values.number, complement: values.complement, district: values.district, city: values.city, state: values.state },
            items: state.cart,
            checkoutKey: state.checkoutKey,
            shipping,
            couponCode: state.couponCode,
            privacyAcknowledged: values.privacyAcknowledged === "true"
          })
        });
        if (result.order.paymentStatus === "approved") {
          state.cart = [];
          state.shippingOptions = [];
          localStorage.removeItem("casa-cart");
          clearCheckoutAttempt();
          await showPixPaymentResult(result.order.id, result.order.paymentStatus, result.order.total, result.order.provider);
          return;
        }
        if (["rejected", "cancelled", "expired", "refunded", "charged_back"].includes(result.order.paymentStatus)) {
          clearCheckoutAttempt();
          await showPixPaymentResult(result.order.id, result.order.paymentStatus, result.order.total, result.order.provider);
          return;
        }
        if (!result.pix) {
          clearCheckoutAttempt();
          showPanel(`<div class="order-confirmation"><span class="confirmation-icon">◷</span><h2>Pagamento em atualização</h2><p>Pedido <b>${e(result.order.id)}</b></p><p id="pix-payment-status" class="payment-status">${e(paymentStatusLabel(result.order.paymentStatus))}</p><button class="outline-button" data-action="pix-check" data-order-id="${e(result.order.id)}">Verificar pagamento</button> <button class="button button-primary" data-action="close">Voltar à loja</button></div>`);
          pixPaymentPollTimer = window.setInterval(() => void refreshPixPayment(result.order.id), 5000);
          return;
        }
        state.cart = [];
        state.shippingOptions = [];
        localStorage.removeItem("casa-cart");
        clearCheckoutAttempt();
        showPixPayment(result.order, result.pix);
      } catch (error) {
        if (submitButton) submitButton.disabled = false;
        throw error;
      }
    }
  } catch (error) {
    toast(error instanceof Error ? error.message : "Não foi possível concluir a solicitação.", true);
  }
});

async function boot() {
  try {
    const data = await api<StoreData>("/api/store");
    state.products = data.products;
    state.categories = data.categories;
    state.paymentConfigured = data.paymentConfigured;
    state.paymentConfigurationMessage = data.paymentConfigurationMessage;
    state.cart = state.cart.filter((line) => data.products.some((product) => product.id === line.id));
    render();
    if (new URLSearchParams(window.location.search).get("payment_return") === "mercadopago") {
      const params = new URLSearchParams(window.location.search);
      await showMercadoPagoReturn(params.get("external_reference") || "", params.get("payment_id") || params.get("collection_id") || "");
    }
  } catch (error) {
    app.innerHTML = `<main class="load-error"><h1>Estamos preparando a Casa de Natal</h1><p>${e(error instanceof Error ? error.message : "API indisponível.")}</p><p>Inicie o projeto com <code>npm run dev</code>.</p></main>`;
  }
}

boot();
