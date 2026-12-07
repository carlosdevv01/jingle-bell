import { inject } from '@vercel/analytics';
import PRODUCT_CATEGORIES from "../shared/product-categories.json";
import "./style.css";

inject();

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
type ProductImageDraft = {
  key: string;
  url: string;
  previewUrl: string;
  file: File | null;
  progress: number;
  uploading: boolean;
  error: string;
  xhr?: XMLHttpRequest;
};

type CartLine = { id: string; quantity: number };
type ShippingOption = { id: string; name: string; price: number; days: string };
type StoreData = { products: Product[]; paymentConfigured: boolean; paymentConfigurationMessage: string; shippingConfigured: boolean };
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

const DEMO_PRODUCT_BADGE = "DEMONSTRAÇÃO";
const PRODUCT_FILTER_CATEGORIES = [
  { category: "Relógios", label: "Relógios" },
  { category: "Perfumes e Beleza", label: "Perfumes" },
  { category: "Moda", label: "Moda" },
  { category: "Acessórios", label: "Acessórios" }
];
const FREE_SHIPPING_OPTIONS: ShippingOption[] = [
  { id: "standard", name: "Entrega padrão", price: 0, days: "Consulte o prazo para seu CEP" }
];
const app = document.querySelector<HTMLDivElement>("#app")!;
const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const initialCart: CartLine[] = JSON.parse(localStorage.getItem("casa-cart") || "[]");
let cepLookupTimer: number | undefined;
let lastCepLookup = "";
let pixPaymentPollTimer: number | undefined;
const state: {
  products: Product[];
  paymentConfigured: boolean;
  paymentConfigurationMessage: string;
  cart: CartLine[];
  checkoutKey: string;
  search: string;
  selectedCategory: string;
  adminProductSearch: string;
  mobileMenuOpen: boolean;
  shippingOptions: ShippingOption[];
  selectedShipping: number;
  couponCode: string;
  couponPercent: number;
  adminAuthenticated: boolean;
  adminSetupRequired: boolean;
  adminData: AdminData | null;
  adminTab: "products" | "orders" | "customers" | "marketing";
  editingProduct: Product | null;
  marketingProductId: string;
  marketingImageIndex: number;
} = {
  products: [],
  paymentConfigured: false,
  paymentConfigurationMessage: "",
  cart: initialCart,
  checkoutKey: "",
  search: "",
  selectedCategory: "",
  adminProductSearch: "",
  mobileMenuOpen: false,
  shippingOptions: [],
  selectedShipping: 0,
  couponCode: "",
  couponPercent: 0,
  adminAuthenticated: false,
  adminSetupRequired: false,
  adminData: null,
  adminTab: "products",
  editingProduct: null,
  marketingProductId: "",
  marketingImageIndex: 0
};
const checkoutAttemptStorageKey = "casa-checkout-attempt";
const submittingProductForms = new WeakSet<HTMLFormElement>();
let adminProductImages: ProductImageDraft[] = [];
let nextProductImageKey = 0;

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
function updateCartIndicators() {
  const count = cartCount();
  document.querySelectorAll<HTMLElement>(".cart-count").forEach((badge) => {
    badge.textContent = String(count);
  });
  document.querySelectorAll<HTMLButtonElement>(".cart-button").forEach((button) => {
    button.setAttribute("aria-label", `Abrir carrinho com ${count} ${count === 1 ? "item" : "itens"}`);
  });
}
const safeImage = (image: string) => /^https:\/\//i.test(image) || image.startsWith("/") ? image : "";
const slugify = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const productUrl = (product: Product) => `/produto/${slugify(product.name)}/${encodeURIComponent(product.id)}`;
const seasonalProductPattern = /natal|guirlanda|pisca[\s-]*pisca/i;
const normalizeProductCopy = (value: string) => value.normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\da-z]+/g, " ").trim();

function uniqueShowcaseProducts(products: Product[]) {
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenDescriptions = new Set<string>();
  const seenImages = new Set<string>();
  return products.filter((product) => {
    const copy = [product.name, product.category, product.description, product.image, ...product.images].join(" ");
    const name = normalizeProductCopy(product.name);
    const description = normalizeProductCopy(product.description);
    const image = safeImage(product.image);
    if (!product.active || (!isDemoProduct(product) && product.stock < 1) || seasonalProductPattern.test(copy) ||
        !image || seenIds.has(product.id) || seenNames.has(name) ||
        seenDescriptions.has(description) || seenImages.has(image)) return false;
    seenIds.add(product.id);
    seenNames.add(name);
    seenDescriptions.add(description);
    seenImages.add(image);
    return true;
  });
}

function productForCurrentRoute() {
  const segments = window.location.pathname.split("/").filter(Boolean);
  if (segments[0] !== "produto" || !segments[2]) return null;
  try {
    return findProduct(decodeURIComponent(segments[2])) || null;
  } catch {
    return null;
  }
}

function setMeta(selector: string, attribute: "name" | "property", key: string, content: string) {
  let element = document.head.querySelector<HTMLMetaElement>(selector);
  if (!element) {
    element = document.createElement("meta");
    element.setAttribute(attribute, key);
    document.head.append(element);
  }
  element.content = content;
}

function updateSeo(product?: Product) {
  document.head.querySelector('meta[name="robots"]')?.remove();
  const canonicalUrl = new URL(product ? productUrl(product) : "/", window.location.origin).href;
  const title = product ? `${product.name} | COMPRA CERTA` : "COMPRA CERTA | Sua escolha inteligente";
  const description = product
    ? `${product.description} ${product.stock > 0 ? `${product.stock} ${product.stock === 1 ? "unidade disponível" : "unidades disponíveis"}.` : "Produto indisponível no momento."} Preço: ${formatMoney(product.price)}.`
    : "COMPRA CERTA: encontre seus produtos favoritos em um só lugar. Consulte preços, disponibilidade e condições de compra.";
  const image = product ? safeImage(product.image) : "/compra-certa-logo.png";
  document.title = title;
  setMeta('meta[name="description"]', "name", "description", description.slice(0, 320));
  setMeta('meta[property="og:type"]', "property", "og:type", product ? "product" : "website");
  setMeta('meta[property="og:title"]', "property", "og:title", title);
  setMeta('meta[property="og:description"]', "property", "og:description", description.slice(0, 320));
  setMeta('meta[property="og:url"]', "property", "og:url", canonicalUrl);
  setMeta('meta[property="og:image"]', "property", "og:image", image ? new URL(image, window.location.origin).href : "");
  setMeta('meta[property="og:image:alt"]', "property", "og:image:alt", product ? product.name : "Logo COMPRA CERTA");
  setMeta('meta[property="product:price:amount"]', "property", "product:price:amount", product ? product.price.toFixed(2) : "");
  setMeta('meta[property="product:price:currency"]', "property", "product:price:currency", product ? "BRL" : "");
  let canonical = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!canonical) {
    canonical = document.createElement("link");
    canonical.rel = "canonical";
    document.head.append(canonical);
  }
  canonical.href = canonicalUrl;

  document.head.querySelector("#product-json-ld")?.remove();
  if (product) {
    const structuredData = {
      "@context": "https://schema.org",
      "@type": "Product",
      name: product.name,
      description: product.description,
      image: (product.images.length ? product.images : [product.image])
        .map(safeImage).filter(Boolean)
        .map((source) => new URL(source, window.location.origin).href),
      category: product.category,
      productID: product.id,
      offers: {
        "@type": "Offer",
        url: canonicalUrl,
        priceCurrency: "BRL",
        price: product.price.toFixed(2),
        availability: product.stock > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock"
      }
    };
    const script = document.createElement("script");
    script.id = "product-json-ld";
    script.type = "application/ld+json";
    script.textContent = JSON.stringify(structuredData);
    document.head.append(script);
  }
}

function storeHeaderMarkup(productPage = false) {
  const sectionUrl = (section: string) => productPage ? `/#${section}` : `#${section}`;
  const homeAction = productPage ? "product-home-link" : "mobile-nav";
  return `
    <div class="announcement"><span aria-hidden="true">✦</span><span>COMPRA CERTA · Sua próxima escolha começa aqui</span><span aria-hidden="true">✦</span></div>
    <header class="site-header">
      <div class="header-inner">
        <a class="brand" href="${productPage ? "/" : "#"}" data-action="${productPage ? "product-home" : "home"}" aria-label="COMPRA CERTA, início">
          <span class="brand-mark"><img src="/compra-certa-logo.png" alt="" /></span><span class="brand-name">COMPRA <b>CERTA</b><small>SUA ESCOLHA INTELIGENTE</small></span>
        </a>
        <nav class="main-nav ${state.mobileMenuOpen ? "is-open" : ""}" id="primary-navigation" aria-label="Navegação principal">
          <a href="${sectionUrl("colecao")}" data-action="${homeAction}">Início</a><a href="${sectionUrl("colecao")}" data-action="${homeAction}">Produtos</a><a href="${sectionUrl("colecao")}" data-action="${homeAction}">Destaques</a>
        </nav>
        <div class="header-actions">
          <label class="search-box"><span aria-hidden="true">⌕</span><input id="search-input" type="search" placeholder="Buscar produtos" value="${e(state.search)}" aria-label="Buscar produtos"></label>
          <button class="account-button" data-action="admin" aria-label="Acesso administrativo" title="Acesso administrativo"><span class="account-icon" aria-hidden="true">♙</span></button>
          <button class="icon-button cart-button" data-action="cart" aria-label="Abrir carrinho com ${cartCount()} ${cartCount() === 1 ? "item" : "itens"}"><svg class="cart-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h2l2.2 11.2h10.6L20 8H6"/><circle cx="9" cy="19" r="1.2"/><circle cx="17" cy="19" r="1.2"/></svg><span class="cart-count">${cartCount()}</span></button>
          <button class="menu-toggle ${state.mobileMenuOpen ? "is-open" : ""}" data-action="mobile-menu" aria-controls="primary-navigation" aria-expanded="${state.mobileMenuOpen}" aria-label="${state.mobileMenuOpen ? "Fechar menu" : "Abrir menu"}"><span></span><span></span><span></span></button>
        </div>
      </div>
    </header>`;
}

function storeFooterMarkup() {
  return `<footer class="site-footer" id="rodape">
    <a class="footer-brand" href="/" data-action="product-home" aria-label="COMPRA CERTA, início">
      <img class="footer-logo" src="/compra-certa-logo.png" alt="" />
      <span class="footer-brand-name"><b>COMPRA CERTA</b><small>SUA ESCOLHA INTELIGENTE</small></span>
    </a>
  </footer>`;
}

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
  const demoOnly = isDemoProduct(product);
  const discountPercent = !demoOnly && product.compareAt && product.compareAt > product.price
    ? Math.round((product.compareAt - product.price) / product.compareAt * 100)
    : 0;
  const outOfStock = product.stock < 1;
  return `<article class="product-card">
    <button class="product-photo" data-action="product-page" data-id="${e(product.id)}" aria-label="Ver detalhes e fotos de ${e(product.name)}">
      <img src="${e(safeImage(product.image))}" alt="${e(product.name)}" loading="lazy" decoding="async" />
      <span class="photo-fallback" aria-hidden="true">✦</span>
      ${product.badge ? `<span class="product-badge">${e(product.badge)}</span>` : ""}
      <span class="photo-view-hint">Ver produto <span aria-hidden="true">↗</span></span>
      ${product.images.length > 1 ? `<span class="photo-count">${product.images.length} fotos</span>` : ""}
    </button>
    <div class="product-info">
      <div class="product-title-row"><h3><a href="${e(productUrl(product))}" data-action="product-page" data-id="${e(product.id)}">${e(product.name)}</a></h3><span class="stock-dot ${outOfStock ? "empty" : ""}" aria-label="${outOfStock ? "Indisponível" : "Disponível"}"></span></div>
      <p class="product-description">${e(product.description)}</p>
      <div class="product-bottom"><div>
        ${!demoOnly && product.compareAt && product.compareAt > product.price ? `<span class="old-price">${formatMoney(product.compareAt)}</span>` : ""}
        ${discountPercent ? `<span class="discount-label">−${discountPercent}%</span>` : ""}
        ${demoOnly ? '<span class="demo-price-label">Valor demonstrativo</span>' : ""}
        <strong class="price">${formatMoney(product.price)}</strong>
      </div>
      </div>
      <div class="product-actions">
        <button class="add-button" data-action="add" data-id="${e(product.id)}" ${outOfStock || demoOnly ? "disabled" : ""} aria-label="${demoOnly ? "Produto demonstrativo, não disponível para compra" : outOfStock ? "Produto indisponível" : `Adicionar ${e(product.name)} ao carrinho`}">
          ${demoOnly ? "Somente demonstração" : outOfStock ? "Esgotado" : '<span aria-hidden="true">+</span> Adicionar ao carrinho'}
        </button>
        <a class="product-details-link" href="${e(productUrl(product))}" data-action="product-page" data-id="${e(product.id)}">Ver detalhes <span aria-hidden="true">↗</span></a>
      </div>
      <p class="stock-label ${demoOnly ? "demo-product-notice" : ""}" role="status">${demoOnly ? "Produto fictício de demonstração — sem venda." : outOfStock ? "Produto indisponível no momento." : `${product.stock} ${product.stock === 1 ? "unidade disponível" : "unidades disponíveis"}`}</p>
    </div>
  </article>`;
}

function renderProductPage(product: Product) {
  const demoOnly = isDemoProduct(product);
  const images = product.images.length ? product.images : [product.image];
  const relatedProducts = state.products.filter((item) => item.category === product.category && item.id !== product.id).slice(0, 4);
  const outOfStock = product.stock < 1;
  const discountPercent = !demoOnly && product.compareAt && product.compareAt > product.price
    ? Math.round((product.compareAt - product.price) / product.compareAt * 100)
    : 0;
  app.innerHTML = `
    ${storeHeaderMarkup(true)}
    <main class="product-page">
      <nav class="product-breadcrumb" aria-label="Trilha de navegação">
        <a href="/" data-action="product-home">Início</a><span aria-hidden="true">/</span><a href="/#colecao" data-action="product-home-link">Produtos</a><span aria-hidden="true">/</span><span aria-current="page">${e(product.name)}</span>
      </nav>
      <section class="product-detail">
        <div class="product-detail-gallery">
          <div class="product-detail-stage">
            <img class="product-main-image" id="product-main-image" src="${e(safeImage(images[0]))}" alt="${e(product.name)}" fetchpriority="high" decoding="async"/>
            ${images.length > 1 ? `<span class="product-image-count" id="product-image-count">1 / ${images.length}</span>` : ""}
          </div>
          ${images.length > 1 ? `<div class="product-detail-thumbnails" aria-label="Fotos do produto">${images.map((image, index) => `<button class="product-detail-thumbnail ${index === 0 ? "selected" : ""}" data-action="product-image" data-index="${index}" aria-label="Ver foto ${index + 1} de ${e(product.name)}"><img src="${e(safeImage(image))}" alt="" loading="lazy" decoding="async"/></button>`).join("")}</div>` : ""}
        </div>
        <div class="product-detail-info">
          ${demoOnly ? '<span class="product-demo-badge">DEMONSTRAÇÃO · SEM VENDA</span>' : ""}
          <h1>${e(product.name)}</h1>
          <p class="product-detail-description">${e(product.description)}</p>
          <div class="product-detail-price">
            ${!demoOnly && product.compareAt && product.compareAt > product.price ? `<span class="old-price">${formatMoney(product.compareAt)}</span>` : ""}
            <strong class="price">${formatMoney(product.price)}</strong>
            ${discountPercent ? `<span class="discount-label">-${discountPercent}%</span>` : ""}
            ${demoOnly ? '<span class="demo-price-label">Valor ilustrativo, sem oferta ou venda</span>' : ""}
          </div>
          ${!demoOnly && state.paymentConfigured ? `<p class="product-payment-note">Pagamento via Pix pelo Mercado Pago. O valor final e as condições são apresentados no checkout.</p>` : ""}
          ${demoOnly ? '<p class="demo-product-notice" role="status">Este item fictício está no catálogo apenas para demonstração. Não é possível adicionar ao carrinho ou concluir a compra.</p>' : `<div class="product-availability ${outOfStock ? "is-out-of-stock" : ""}" role="status">
            <span class="stock-dot ${outOfStock ? "empty" : ""}" aria-hidden="true"></span>
            <span>${outOfStock ? "Indisponível no momento" : `${product.stock} ${product.stock === 1 ? "unidade disponível" : "unidades disponíveis"}`}</span>
          </div>`}
          ${demoOnly ? '<div class="product-purchase-row"><button class="button button-primary product-add-button" disabled>Compra desativada para demonstração</button></div>' : `<div class="product-purchase-row">
            <div class="product-quantity">
              <button type="button" data-action="product-quantity" data-delta="-1" aria-label="Diminuir quantidade" ${outOfStock ? "disabled" : ""}>−</button>
              <input id="product-quantity" class="product-quantity-value" type="number" min="1" max="${product.stock}" value="1" inputmode="numeric" aria-label="Quantidade" ${outOfStock ? "disabled" : ""}/>
              <button type="button" data-action="product-quantity" data-delta="1" aria-label="Aumentar quantidade" ${outOfStock ? "disabled" : ""}>+</button>
            </div>
            <button class="button button-primary product-add-button" data-action="product-add" data-id="${e(product.id)}" ${outOfStock ? "disabled" : ""}>Adicionar ao carrinho</button>
          </div>`}
          ${!demoOnly && state.paymentConfigured ? `<button class="button product-buy-button" data-action="product-buy" data-id="${e(product.id)}" ${outOfStock ? "disabled" : ""}>${outOfStock ? "Produto indisponível" : "Comprar agora"}</button>` : ""}
          <div class="product-purchase-information">
            ${demoOnly ? "" : `${state.paymentConfigured ? `<article><span aria-hidden="true">✧</span><div><b>Pagamento</b><p>Pix processado pelo Mercado Pago. Consulte as condições no checkout.</p></div></article>` : ""}
            <article><span aria-hidden="true">◇</span><div><b>Entrega</b><p>Consulte as condições e o prazo de entrega durante a finalização da compra.</p></div></article>`}
          </div>
        </div>
      </section>
      <section class="product-description-section">
        <span class="eyebrow dark">DETALHES DO PRODUTO</span><h2>Sobre este produto</h2><p>${e(product.description)}</p>
      </section>
      ${relatedProducts.length ? `<section class="related-products"><div class="section-heading"><div><span class="eyebrow dark">MAIS PARA DESCOBRIR</span><h2>Produtos relacionados</h2></div><a class="text-link" href="/#colecao" data-action="product-home-link">Ver produtos <span>→</span></a></div><div class="product-grid">${relatedProducts.map(productCard).join("")}</div></section>` : ""}
    </main>
    ${storeFooterMarkup()}
    <div id="overlay-root"></div>
    <div id="toast" class="toast" role="status" aria-live="polite"></div>`;
  const mainImage = document.querySelector<HTMLImageElement>("#product-main-image");
  mainImage?.addEventListener("error", () => mainImage.classList.add("image-failed"), { once: true });
  document.querySelectorAll<HTMLImageElement>(".product-detail-thumbnail img").forEach((image) => {
    image.addEventListener("error", () => image.classList.add("image-failed"), { once: true });
  });
}

function renderProductNotFound() {
  app.innerHTML = `<main class="product-not-found"><span class="eyebrow dark">COMPRA CERTA</span><h1>Produto não encontrado</h1><p>Este produto não está disponível no catálogo.</p><a class="button button-primary" href="/" data-action="product-home">Voltar à loja</a></main>`;
  updateSeo();
  document.title = "Produto não encontrado | COMPRA CERTA";
  setMeta('meta[name="description"]', "name", "description", "Este produto não está disponível no catálogo da COMPRA CERTA.");
  setMeta('meta[name="robots"]', "name", "robots", "noindex, nofollow");
  document.head.querySelector('link[rel="canonical"]')?.remove();
}

function navigateToProduct(product: Product) {
  state.mobileMenuOpen = false;
  history.pushState(null, "", productUrl(product));
  render();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function isDemoProduct(product: Product) {
  return product.badge === DEMO_PRODUCT_BADGE;
}

function addProductToCart(product: Product, quantity: number) {
  if (isDemoProduct(product)) return toast("Produto demonstrativo: a compra está desativada.", true);
  if (!Number.isInteger(quantity) || quantity < 1) return toast("Informe uma quantidade válida.", true);
  if (product.stock < 1) return toast("Este produto está indisponível.", true);
  const line = state.cart.find((item) => item.id === product.id);
  if (line && line.quantity + quantity > product.stock) {
    return toast("A quantidade solicitada ultrapassa o estoque disponível.", true);
  }
  if (line) line.quantity += quantity;
  else state.cart.push({ id: product.id, quantity });
  persistCart();
  toast("Adicionado ao carrinho.");
}

function selectProductImage(product: Product, index: number) {
  const images = product.images.length ? product.images : [product.image];
  const selectedIndex = Math.max(0, Math.min(index, images.length - 1));
  const mainImage = document.querySelector<HTMLImageElement>("#product-main-image");
  if (mainImage) {
    mainImage.src = safeImage(images[selectedIndex]);
    mainImage.alt = `${product.name} — foto ${selectedIndex + 1}`;
    mainImage.classList.remove("image-failed");
  }
  const count = document.querySelector<HTMLElement>("#product-image-count");
  if (count) count.textContent = `${selectedIndex + 1} / ${images.length}`;
  document.querySelectorAll<HTMLButtonElement>(".product-detail-thumbnail").forEach((button) => {
    button.classList.toggle("selected", Number(button.dataset.index) === selectedIndex);
  });
}

function render() {
  const pathname = window.location.pathname.replace(/\/+$/, "") || "/";
  if (pathname.startsWith("/produto/")) {
    const product = productForCurrentRoute();
    if (!product) {
      renderProductNotFound();
      return;
    }
    if (pathname !== productUrl(product)) history.replaceState(null, "", productUrl(product));
    updateSeo(product);
    renderProductPage(product);
    return;
  }
  updateSeo();
  const filtered = state.products.filter((product) =>
    PRODUCT_CATEGORIES.includes(product.category) &&
    (!state.selectedCategory || product.category === state.selectedCategory) &&
    `${product.name} ${product.description} ${product.category}`.toLowerCase().includes(state.search.toLowerCase())
  );
  const featuredProducts = uniqueShowcaseProducts(filtered);
  app.innerHTML = `
    ${storeHeaderMarkup()}
    <main>
      <section class="featured-catalog section-wrap" id="colecao" aria-labelledby="featured-products-title">
        <div class="section-heading"><div><span class="eyebrow">COMPRA CERTA</span><h2 id="featured-products-title">PRODUTOS</h2><p> </p></div></div>
        <div class="category-filter" role="group" aria-label="Filtrar produtos por categoria">
          <span class="category-filter-label">Categorias</span>
          <div class="category-filter-options">
            <button class="category-filter-button ${state.selectedCategory ? "" : "is-selected"}" data-action="filter-category" data-category="" aria-pressed="${!state.selectedCategory}">Todas</button>
            ${PRODUCT_FILTER_CATEGORIES.map(({ category, label }) => `<button class="category-filter-button ${state.selectedCategory === category ? "is-selected" : ""}" data-action="filter-category" data-category="${e(category)}" aria-pressed="${state.selectedCategory === category}">${e(label)}</button>`).join("")}
          </div>
        </div>
        ${featuredProducts.length ? `<div class="product-grid">${featuredProducts.map(productCard).join("")}</div>` : `<p class="featured-catalog-empty">${state.selectedCategory || state.search ? "Nenhum produto encontrado nesta categoria. Tente outra categoria ou busca." : "No momento, não há produtos atuais com estoque disponível. Confira novamente em breve."}</p>`}
      </section>
    </main>
    ${storeFooterMarkup()}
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

function showPanel(contents: string, mode = "modal", panelClass = "") {
  const root = document.querySelector<HTMLDivElement>("#overlay-root")!;
  root.innerHTML = `<div class="overlay ${mode === "drawer" ? "overlay-drawer" : ""}" data-action="close-overlay"><section class="${mode === "drawer" ? "cart-drawer" : "modal-card"} ${e(panelClass)}" role="dialog" aria-modal="true">${contents}</section></div>`;
  document.body.classList.add("has-overlay");
}

function closePanel() {
  if (pixPaymentPollTimer !== undefined) window.clearInterval(pixPaymentPollTimer);
  pixPaymentPollTimer = undefined;
  const root = document.querySelector<HTMLDivElement>("#overlay-root");
  if (root) root.innerHTML = "";
  document.body.classList.remove("has-overlay");
}

const CHECKOUT_STEPS = ["Identificação", "Endereço", "Pedido", "Entrega", "Pix", "Confirmação"];

function checkoutStepsMarkup(activeStep = 0) {
  return `<ol class="checkout-steps" aria-label="Etapas do pedido">${CHECKOUT_STEPS.map((label, index) => {
    const step = index + 1;
    const classes = activeStep === step ? "is-current" : activeStep > step ? "is-complete" : "";
    return `<li class="${classes}" ${activeStep === step ? 'aria-current="step"' : ""}><span>${String(step).padStart(2, "0")}</span><small>${label}</small></li>`;
  }).join("")}</ol>`;
}

function checkoutStepHeading(step: number, title: string, id: string) {
  return `<h3 class="checkout-section-title" id="${e(id)}"><span>${String(step).padStart(2, "0")}</span>${e(title)}</h3>`;
}

function checkoutOrderSummaryMarkup() {
  const lines = state.cart.map((line) => ({ line, product: findProduct(line.id) })).filter((item) => item.product);
  return `<section class="checkout-order-summary" aria-label="Resumo dos produtos">
    <div class="checkout-order-summary-heading"><h4>Itens do carrinho</h4><strong>${formatMoney(cartSubtotal())}</strong></div>
    <ul>${lines.map(({ line, product }) => `<li>
      <img src="${e(safeImage(product!.image))}" alt="${e(product!.name)}" loading="lazy" decoding="async"/>
      <span class="checkout-summary-product"><b>${e(product!.name)}</b><small>${line.quantity} × ${formatMoney(product!.price)}</small></span>
      <strong>${formatMoney(product!.price * line.quantity)}</strong>
    </li>`).join("")}</ul>
  </section>`;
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
  const hasDemoItems = lines.some(({ product }) => isDemoProduct(product!));
  const subtotal = cartSubtotal();
  showPanel(`<div class="drawer-header"><div><span class="eyebrow dark">SUA SELEÇÃO</span><h2>Carrinho <span>(${cartCount()})</span></h2></div><button class="close-button" data-action="close" aria-label="Fechar carrinho">×</button></div>
    ${lines.length ? `${hasDemoItems ? "" : `<div class="free-shipping-note">✦ Entrega padrão gratuita.</div>`}` : ""}
    ${lines.length ? `<div class="cart-lines">${lines.map(({ product, line }) => `<article class="cart-line"><img src="${e(safeImage(product!.image))}" alt="${e(product!.name)}" loading="lazy" decoding="async"/><div class="cart-line-info"><b>${e(product!.name)}</b><span>${isDemoProduct(product!) ? "Valor demonstrativo" : `${formatMoney(product!.price)} cada`}</span><strong class="cart-line-subtotal">${isDemoProduct(product!) ? "Sem venda" : `Subtotal: ${formatMoney(product!.price * line.quantity)}`}</strong>${isDemoProduct(product!) ? "" : `<div class="quantity-control" aria-label="Quantidade de ${e(product!.name)}"><button data-action="quantity" data-id="${e(product!.id)}" data-delta="-1" aria-label="Diminuir ${e(product!.name)}" ${line.quantity <= 1 ? "disabled" : ""}>−</button><span>${line.quantity}</span><button data-action="quantity" data-id="${e(product!.id)}" data-delta="1" aria-label="Aumentar ${e(product!.name)}" ${line.quantity >= product!.stock ? "disabled" : ""}>+</button></div>`}</div><button class="remove-button" data-action="remove" data-id="${e(product!.id)}" aria-label="Remover ${e(product!.name)} da sacola">×</button></article>`).join("")}</div>
    <div class="cart-summary">${hasDemoItems ? `<p class="demo-product-notice">O carrinho contém produto(s) de demonstração e não pode ser finalizado.</p><button class="button button-primary full-button" disabled>Compra desativada</button>` : `<div><span>Subtotal dos produtos</span><b>${formatMoney(subtotal)}</b></div><div><span>Entrega padrão</span><b>Grátis</b></div><div class="cart-grand-total"><span>Total</span><strong>${formatMoney(subtotal)}</strong></div><p>Consulte as condições de entrega no checkout.</p><button class="button button-primary full-button" data-action="checkout">Continuar para entrega <span>→</span></button><div class="secure-note">${state.paymentConfigured ? "✧ Pagamento via Pix pelo Mercado Pago" : `✧ ${e(state.paymentConfigurationMessage || "Configure o acesso ao Mercado Pago.")}`}</div>`}<button class="cart-continue-button" data-action="close">Continuar comprando</button></div>` :  `<div class="cart-empty"><span aria-hidden="true">♧</span><h3>Seu carrinho está vazio</h3><p>Explore o catálogo e adicione seus produtos favoritos para continuar.</p><button class="button button-primary" data-action="close">Continuar comprando</button></div>`}`, "drawer");
}

function openCheckout() {
  if (!state.cart.length) return;
  if (state.cart.some(({ id }) => {
    const product = findProduct(id);
    return product && isDemoProduct(product);
  })) return toast("Remova os produtos de demonstração antes de finalizar a compra.", true);
  checkoutKeyForCurrentCart();
  state.shippingOptions = FREE_SHIPPING_OPTIONS;
  state.selectedShipping = 0;
  state.couponCode = "";
  state.couponPercent = 0;
  lastCepLookup = "";
  closePanel();
  const subtotal = cartSubtotal();
  showPanel(`<div class="modal-heading"><div><span class="eyebrow dark">QUASE LÁ</span><h2>Finalizar pedido</h2></div><button class="close-button" data-action="close" aria-label="Fechar checkout">×</button></div>
    ${checkoutStepsMarkup()}
    <div class="checkout-disclaimer">${state.paymentConfigured ? "Pague com <b>Pix pelo Mercado Pago</b>. O QR Code será gerado para este pedido." : `O checkout está indisponível: ${e(state.paymentConfigurationMessage || "configure o acesso ao Mercado Pago.")} Nenhum pedido ou pagamento será criado.`} A entrega padrão é gratuita.</div>
    <form id="checkout-form" class="checkout-form">
      <section class="checkout-section" aria-labelledby="checkout-identification-heading">
        ${checkoutStepHeading(1, "Identificação do cliente", "checkout-identification-heading")}
        <p class="required-fields-note">Campos marcados com * são obrigatórios. Celular e complemento são opcionais.</p>
        <div class="form-grid"><label>Nome completo *<input name="name" autocomplete="name" required maxlength="120"/></label><label>E-mail *<input name="email" type="email" autocomplete="email" required maxlength="160"/></label><label>CPF ou CNPJ *<input name="taxId" inputmode="numeric" autocomplete="off" required minlength="11" maxlength="14" pattern="\\d{11}|\\d{14}" placeholder="Somente números"/></label><label>Celular (opcional)<input name="phone" type="tel" autocomplete="tel" maxlength="30" placeholder="(11) 99999-9999"/></label></div>
      </section>
      <section class="checkout-section" aria-labelledby="checkout-address-heading">
        ${checkoutStepHeading(2, "Endereço e CEP", "checkout-address-heading")}
        <div class="form-grid"><label class="span-two">CEP *<input name="cep" inputmode="numeric" autocomplete="postal-code" maxlength="9" placeholder="00000-000" required/><small id="cep-status" class="field-hint">Digite seu CEP para preencher o endereço automaticamente.</small></label>
        <label class="span-two">Endereço *<input name="street" autocomplete="street-address" required maxlength="120"/></label><label>Número *<input name="number" required maxlength="20"/></label><label>Complemento (opcional)<input name="complement" maxlength="80"/></label><label>Bairro *<input name="district" required maxlength="100"/></label><label>Cidade *<input name="city" autocomplete="address-level2" required maxlength="100"/></label><label>Estado (UF) *<input name="state" autocomplete="address-level1" required minlength="2" maxlength="2"/></label></div>
      </section>
      <section class="checkout-section" aria-labelledby="checkout-summary-heading">
        ${checkoutStepHeading(3, "Resumo dos produtos", "checkout-summary-heading")}
        ${checkoutOrderSummaryMarkup()}
      </section>
      <section class="checkout-section" aria-labelledby="checkout-delivery-heading">
        ${checkoutStepHeading(4, "Frete e entrega", "checkout-delivery-heading")}
        <div id="shipping-options" class="shipping-options">${shippingOptionsMarkup()}</div>
      </section>
      <section class="checkout-section" aria-labelledby="checkout-payment-heading">
        ${checkoutStepHeading(5, "Pagamento via Pix", "checkout-payment-heading")}
        <div class="payment-provider-note"><span aria-hidden="true">✦</span><p><b>Pix via Mercado Pago</b><small>O QR Code e o código copia e cola são gerados para este pedido. O status será atualizado após a confirmação do provedor.</small></p></div>
      </section>
      <div class="coupon-box"><label for="coupon-code">Cupom de desconto</label><div><input id="coupon-code" value="${e(state.couponCode)}" placeholder="Digite seu cupom" autocomplete="off"/><button type="button" class="outline-button" data-action="apply-coupon">Aplicar</button></div><p id="coupon-message" class="field-hint">Informe um cupom válido, se tiver.</p></div>
      <div class="checkout-total"><span>Produtos</span><b>${formatMoney(subtotal)}</b><span id="discount-label">${state.couponCode ? `Cupom ${e(state.couponCode)}` : "Desconto"}</span><b id="checkout-discount">-${formatMoney(0)}</b><span>Entrega padrão</span><b id="checkout-shipping">Grátis</b><strong>Total estimado</strong><strong id="checkout-total">${formatMoney(subtotal)}</strong></div>
      <details class="checkout-privacy"><summary>Como usamos seus dados</summary><p>Usamos nome, contato, endereço e itens do pedido para atendimento e entrega. O CPF/CNPJ é enviado ao Mercado Pago para processar o pagamento Pix e não é armazenado pela loja. O CEP informado é consultado no serviço público ViaCEP. Dados de pagamento são processados pelo Mercado Pago, sem armazenamento pela loja. Antes da operação comercial, a loja precisa definir seu canal de privacidade, prazos de retenção e política completa.</p></details>
      <label class="privacy-ack"><input type="checkbox" name="privacyAcknowledged" value="true" required/><span>* Li o aviso de privacidade e estou ciente do uso dos meus dados para processar este pedido.</span></label>
      <div class="checkout-confirmation-note"><b>06 · Confirmação do pedido</b><span>Após continuar, você verá o QR Code Pix e poderá acompanhar o status do pagamento.</span></div>
      <button class="button button-primary full-button checkout-submit" type="submit" ${state.paymentConfigured ? "" : "disabled"}>${state.paymentConfigured ? "Confirmar e gerar Pix" : "Pagamento indisponível"} <span aria-hidden="true">→</span></button>
    </form>`, "modal", "checkout-panel");
}

function shippingOptionsMarkup() {
  return `<p class="shipping-hint">Confira a opção de entrega e o prazo antes de finalizar seu pedido.</p>${state.shippingOptions.map((option, index) => `<label class="shipping-option"><input type="radio" name="shipping" value="${index}" ${index === state.selectedShipping ? "checked" : ""}/><span><b>${e(option.name)}</b><small>${e(option.days)}</small></span><strong>${formatMoney(option.price)}</strong></label>`).join("")}`;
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
  showPanel(`<div class="modal-heading"><div><span class="eyebrow dark">COMPRA CERTA</span><h2>${session.setupRequired ? "Configurar administração" : "Acesso administrativo"}</h2></div><button class="close-button" data-action="close" aria-label="Fechar">×</button></div>
    <p class="admin-intro">${session.setupRequired ? "Crie a primeira conta de administração. Use uma senha forte, com pelo menos 12 caracteres." : "Entre para gerenciar produtos, pedidos e clientes."}</p>
    <form id="admin-login-form" class="stack-form"><label>E-mail<input name="email" type="email" autocomplete="username" required/></label><label>Senha<input name="password" type="password" autocomplete="${session.setupRequired ? "new-password" : "current-password"}" minlength="${session.setupRequired ? "12" : "1"}" maxlength="128" required/></label>
    ${session.setupRequired ? `<p class="privacy-note">A senha é armazenada como hash seguro no servidor. A conta fica protegida por sessão HttpOnly.</p>` : ""}
    <button class="button button-primary full-button" type="submit">${session.setupRequired ? "Criar acesso seguro" : "Entrar"}</button></form>`);
}

function renderAdmin() {
  if (!state.adminData) return;
  const data = state.adminData;
  const content = state.adminTab === "products" ? adminProductsMarkup(data.products) :
    state.adminTab === "orders" ? adminOrdersMarkup(data.orders) :
      state.adminTab === "customers" ? adminCustomersMarkup(data.customers) : marketingMarkup(data.products);
  showPanel(`<div class="admin-header"><div><span class="eyebrow dark">COMPRA CERTA</span><h2>Painel da loja</h2></div><div><button class="outline-button" data-action="admin-logout">Sair</button><button class="close-button" data-action="close" aria-label="Fechar">×</button></div></div>
    <div class="admin-nav"><button data-action="admin-tab" data-tab="products" class="${state.adminTab === "products" ? "active" : ""}">Produtos</button><button data-action="admin-tab" data-tab="orders" class="${state.adminTab === "orders" ? "active" : ""}">Pedidos <span>${data.orders.length}</span></button><button data-action="admin-tab" data-tab="customers" class="${state.adminTab === "customers" ? "active" : ""}">Clientes <span>${data.customers.length}</span></button><button data-action="admin-tab" data-tab="marketing" class="${state.adminTab === "marketing" ? "active" : ""}">Marketing</button></div>
    ${content}`);
  if (state.adminTab === "marketing") void renderMarketingArtwork();
}

function marketingProducts(products: Product[]) {
  return products.filter((product) => product.active && product.stock > 0 && !isDemoProduct(product) &&
    Number.isFinite(product.price) && product.price > 0 && marketingProductImages(product).length > 0);
}

function marketingProductImages(product: Product) {
  return [...new Set([product.image, ...product.images].map(safeImage).filter(Boolean))];
}

function marketingMarkup(products: Product[]) {
  const eligible = marketingProducts(products);
  if (!eligible.length) {
    return `<div class="admin-content"><div class="admin-section-heading"><div><h3>Publicações com foto</h3><p>Prepare uma arte vertical usando a fotografia original do catálogo.</p></div></div><p class="empty-state">Não há produtos ativos, em estoque, com preço e fotografia cadastrados para divulgar.</p></div>`;
  }
  if (!eligible.some((product) => product.id === state.marketingProductId)) {
    state.marketingProductId = eligible[0].id;
    state.marketingImageIndex = 0;
  }
  const product = eligible.find((item) => item.id === state.marketingProductId)!;
  const images = marketingProductImages(product);
  state.marketingImageIndex = Math.min(state.marketingImageIndex, images.length - 1);
  const productLink = new URL(productUrl(product), "https://compracerta.website").href;
  const hashtags = [...new Set([product.name, product.category, "CompraCerta"]
    .map((tag) => slugify(tag).replace(/-/g, ""))
    .filter(Boolean))].map((tag) => `#${tag}`).join(" ");
  const caption = `✨ ${product.name}\n\n${product.description}\n\nPor ${formatMoney(product.price)}.\n\nCompre agora: ${productLink}\n\n${hashtags}`;
  return `<div class="admin-content marketing-content"><div class="admin-section-heading"><div><h3>Publicações com foto</h3><p>Crie uma imagem promocional vertical 9:16 com dados reais do catálogo.</p></div></div>
    <div class="marketing-layout"><section class="marketing-controls"><label>Produto<select id="marketing-product">${eligible.map((item) => `<option value="${e(item.id)}" ${item.id === product.id ? "selected" : ""}>${e(item.name)} — ${formatMoney(item.price)}</option>`).join("")}</select></label>
      <fieldset class="marketing-photo-picker"><legend>Escolha uma fotografia original</legend><div class="marketing-photo-options">${images.map((image, index) => `<button type="button" class="marketing-photo-option ${index === state.marketingImageIndex ? "selected" : ""}" data-action="marketing-image" data-index="${index}" aria-label="Usar fotografia ${index + 1}" aria-pressed="${index === state.marketingImageIndex}"><img src="${e(image)}" alt="Fotografia original ${index + 1} de ${e(product.name)}"/></button>`).join("")}</div></fieldset>
      <label>Legenda sugerida<textarea id="marketing-caption" readonly rows="7">${e(caption)}</textarea></label>
      <p class="marketing-note">A imagem do produto é mantida sem filtros nem recortes. A arte inclui apenas a identidade Compra Certa, o nome, o preço atual e a chamada de compra.</p>
      <div class="marketing-actions"><button class="outline-button" type="button" data-action="copy-marketing-caption">Copiar legenda</button><button class="button button-primary" type="button" data-action="download-marketing-art" disabled>Baixar arte PNG</button><button class="outline-button" type="button" data-action="open-tiktok">Abrir TikTok para publicar</button></div>
      <p id="marketing-status" class="marketing-status" role="status">Preparando a arte...</p></section>
      <section class="marketing-preview"><span class="eyebrow dark">PRÉVIA 9:16 · ÁREA SEGURA DO TIKTOK</span><div class="marketing-preview-stage"><canvas id="marketing-art-canvas" width="1080" height="1920" aria-label="Arte promocional 1080 por 1920 pixels"></canvas><span class="tiktok-mask tiktok-mask-top" aria-hidden="true"></span><span class="tiktok-mask tiktok-mask-bottom" aria-hidden="true"></span><span class="tiktok-mask tiktok-mask-left" aria-hidden="true"></span><span class="tiktok-mask tiktok-mask-right" aria-hidden="true"></span></div></section></div></div>`;
}

function canvasTextLines(context: CanvasRenderingContext2D, text: string, maxWidth: number) {
  const lines: string[] = [];
  let line = "";
  for (const word of text.trim().split(/\s+/)) {
    if (context.measureText(word).width > maxWidth) {
      for (const character of word) {
        const candidate = line + character;
        if (context.measureText(candidate).width > maxWidth && line) {
          lines.push(line);
          line = character;
        } else {
          line = candidate;
        }
      }
      continue;
    }
    const candidate = line ? `${line} ${word}` : word;
    if (context.measureText(candidate).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function drawFittedCanvasText(
  context: CanvasRenderingContext2D,
  text: string,
  centerX: number,
  top: number,
  maxWidth: number,
  maxHeight: number,
  fontFamily: string,
  weight: number,
  maxFontSize: number,
  minFontSize: number,
  maxLines: number
) {
  let fontSize = maxFontSize;
  let lines: string[] = [];
  for (; fontSize >= minFontSize; fontSize -= 1) {
    context.font = `${weight} ${fontSize}px ${fontFamily}`;
    lines = canvasTextLines(context, text, maxWidth);
    if (lines.length <= maxLines && lines.length * fontSize * 1.15 <= maxHeight) break;
  }
  fontSize = Math.max(fontSize, minFontSize);
  context.font = `${weight} ${fontSize}px ${fontFamily}`;
  lines = canvasTextLines(context, text, maxWidth);
  context.textAlign = "center";
  context.textBaseline = "top";
  lines.forEach((line, index) => {
    context.fillText(line, centerX, top + index * fontSize * 1.15, maxWidth);
  });
  context.textAlign = "start";
  return lines.length * fontSize * 1.15;
}

function drawContainedImage(
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
  x: number,
  y: number,
  width: number,
  height: number
) {
  const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
  const drawWidth = image.naturalWidth * scale;
  const drawHeight = image.naturalHeight * scale;
  context.drawImage(image, x + (width - drawWidth) / 2, y + (height - drawHeight) / 2, drawWidth, drawHeight);
}

async function loadMarketingImage(source: string) {
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = source;
  await image.decode();
  return image;
}

async function renderMarketingArtwork() {
  const product = state.adminData?.products.find((item) => item.id === state.marketingProductId);
  const canvas = document.querySelector<HTMLCanvasElement>("#marketing-art-canvas");
  const status = document.querySelector<HTMLElement>("#marketing-status");
  if (!product || !canvas || !status) return;
  const imageUrl = marketingProductImages(product)[state.marketingImageIndex];
  if (!imageUrl) return;
  const downloadButton = document.querySelector<HTMLButtonElement>('[data-action="download-marketing-art"]');
  if (downloadButton) downloadButton.disabled = true;
  status.textContent = "Preparando a arte...";
  try {
    const [image, logo] = await Promise.all([
      loadMarketingImage(imageUrl),
      loadMarketingImage("/compra-certa-logo.png")
    ]);
    if (!canvas.isConnected || product.id !== state.marketingProductId ||
        imageUrl !== marketingProductImages(product)[state.marketingImageIndex]) return;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Seu navegador não conseguiu preparar a imagem.");
    context.clearRect(0, 0, canvas.width, canvas.height);
    const background = context.createLinearGradient(0, 0, 0, 1920);
    background.addColorStop(0, "#080808");
    background.addColorStop(1, "#11100d");
    context.fillStyle = background;
    context.fillRect(0, 0, 1080, 1920);
    context.strokeStyle = "#d6a637";
    context.lineWidth = 3;
    context.strokeRect(108, 288, 864, 1152);
    const headerAccent = context.createLinearGradient(0, 0, 1080, 0);
    headerAccent.addColorStop(0, "#8f6418");
    headerAccent.addColorStop(0.5, "#f5d477");
    headerAccent.addColorStop(1, "#8f6418");
    context.fillStyle = headerAccent;
    context.fillRect(160, 418, 760, 3);
    drawContainedImage(context, logo, 478, 302, 124, 104);
    context.fillStyle = "#f0c45b";
    context.font = "600 23px 'DM Sans', sans-serif";
    context.letterSpacing = "5px";
    context.textAlign = "center";
    context.fillText("OFERTA ESPECIAL", 540, 442);
    context.fillStyle = "#f5e5bb";
    drawFittedCanvasText(context, product.name, 540, 472, 820, 112, "'Playfair Display', Georgia, serif", 600, 50, 25, 3);
    context.fillStyle = "#f6f3eb";
    context.fillRect(150, 605, 780, 450);
    context.strokeStyle = "#d6a637";
    context.lineWidth = 2;
    context.strokeRect(150, 605, 780, 450);
    drawContainedImage(context, image, 180, 625, 720, 410);
    context.fillStyle = "#d8b65f";
    context.font = "700 27px 'DM Sans', sans-serif";
    context.letterSpacing = "0px";
    context.textAlign = "center";
    context.fillText("PREÇO ESPECIAL", 540, 1100);
    context.fillStyle = "#f5d477";
    context.font = "700 70px 'DM Sans', sans-serif";
    context.textAlign = "center";
    context.fillText(formatMoney(product.price), 540, 1138, 820);
    const buttonGradient = context.createLinearGradient(250, 1252, 830, 1358);
    buttonGradient.addColorStop(0, "#f5d477");
    buttonGradient.addColorStop(1, "#c18a21");
    context.fillStyle = buttonGradient;
    context.fillRect(250, 1250, 580, 100);
    context.fillStyle = "#11100d";
    context.font = "700 39px 'DM Sans', sans-serif";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText("COMPRE AGORA!", 540, 1300, 530);
    context.textAlign = "start";
    context.textBaseline = "alphabetic";
    context.fillStyle = "#d8b65f";
    context.font = "500 20px 'DM Sans', sans-serif";
    context.textAlign = "center";
    context.fillText("COMPRACERTA.WEBSITE", 540, 1400);
    context.textAlign = "start";
    if (downloadButton) downloadButton.disabled = false;
    status.textContent = "Arte pronta para baixar. O preço exibido é o preço atual do catálogo.";
  } catch (error) {
    status.textContent = error instanceof Error
      ? `${error.message} Confira se a fotografia original está acessível e permite exportação.`
      : "Não foi possível gerar a arte com esta fotografia.";
  }
}

function adminProductRowsMarkup(products: Product[]) {
  const search = state.adminProductSearch.trim().toLocaleLowerCase("pt-BR");
  const filteredProducts = products.filter((product) =>
    !search || `${product.name} ${product.category} ${product.id}`.toLocaleLowerCase("pt-BR").includes(search)
  );
  return filteredProducts.map((product) => `<article class="admin-product-row"><img src="${e(safeImage(product.image))}" alt=""/><div class="admin-product-detail"><b>${e(product.name)}</b></div><span class="admin-product-price">${formatMoney(product.price)}${product.compareAt !== null && product.compareAt > product.price ? `<del>${formatMoney(product.compareAt)}</del>` : ""}</span><span class="${product.stock < 4 ? "low-stock" : ""}">${product.stock} un.</span><span class="admin-product-status ${product.active ? "is-active" : "is-inactive"}">${product.active ? "Ativo" : "Inativo"}</span><button class="outline-button" data-action="edit-product" data-id="${e(product.id)}">Editar</button><button class="outline-button admin-archive-button" data-action="${product.active ? "archive-product" : "delete-product"}" data-id="${e(product.id)}">${product.active ? "Arquivar" : "Excluir"}</button></article>`).join("") || `<p class="empty-state">${search ? "Nenhum produto corresponde à pesquisa." : "Nenhum produto cadastrado."}</p>`;
}

function adminProductCategoryField(product: Product) {
  const currentCategoryIsValid = PRODUCT_CATEGORIES.includes(product.category);
  const categoryPlaceholder = currentCategoryIsValid ? "" : '<option value="" selected disabled>Selecione uma categoria</option>';
  return `<label>Categoria<select name="category" required>${categoryPlaceholder}${PRODUCT_CATEGORIES.map((category) => `<option value="${e(category)}" ${product.category === category ? "selected" : ""}>${e(category)}</option>`).join("")}</select></label>`;
}

function adminProductsMarkup(products: Product[]) {
  const edit = state.editingProduct;
  return `<div class="admin-content"><div class="admin-section-heading"><div><h3>Catálogo</h3><p>${products.length} produtos cadastrados</p></div><button class="button button-primary" data-action="new-product">+ Novo produto</button></div>
    ${edit ? `<form id="product-form" class="product-admin-form"><input type="hidden" name="id" value="${e(edit.id)}"/><label>Nome<input name="name" required maxlength="100" value="${e(edit.name)}"/></label>${adminProductCategoryField(edit)}<label>Preço atual (R$)<input name="price" type="text" inputmode="decimal" autocomplete="off" required value="${formatPriceInput(edit.price)}"/></label><label>Preço anterior (opcional)<input name="compareAt" type="text" inputmode="decimal" autocomplete="off" value="${formatPriceInput(edit.compareAt)}"/></label><label>Estoque<input name="stock" type="number" min="0" step="1" required value="${edit.stock}"/></label><label>Selo<input name="badge" maxlength="30" value="${e(edit.badge)}"/></label><label class="span-two">Descrição<textarea name="description" required maxlength="500" rows="3">${e(edit.description)}</textarea></label><label class="product-active-toggle"><input name="active" type="checkbox" ${edit.active ? "checked" : ""}/> Anúncio ativo</label><section class="span-two product-image-field"><h4>Fotografias</h4><div class="product-image-dropzone" data-product-image-dropzone><p>Arraste as imagens até aqui ou selecione arquivos JPG, PNG ou WEBP (máximo 4 MB cada e 12 por produto).</p><button class="outline-button" type="button" data-action="choose-product-images">Selecionar fotografias</button><input id="product-image-files" type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" multiple hidden/></div><div class="product-image-list" id="product-image-list">${productImageDraftMarkup()}</div></section><div class="admin-form-actions"><button type="button" class="outline-button" data-action="cancel-product">Cancelar</button><button class="button button-primary" type="submit">Salvar produto</button></div></form>` : ""}
    <label class="admin-product-search">Pesquisar produtos<input id="admin-product-search" type="search" value="${e(state.adminProductSearch)}" placeholder="Nome, categoria ou código"/></label>
    <div class="admin-product-list">${adminProductRowsMarkup(products)}</div></div>`;
}

function productImageDraftMarkup() {
  if (!adminProductImages.length) return `<p class="empty-state">Adicione pelo menos uma fotografia para salvar o produto.</p>`;
  return adminProductImages.map((image, index) => {
    const source = image.file ? image.previewUrl : safeImage(image.url);
    const status = image.error || (image.uploading
      ? `Enviando ${image.progress}%`
      : image.file
        ? "Aguardando envio"
        : "Salva no armazenamento");
    return `<article class="product-image-draft"><img src="${e(source)}" alt="Prévia da fotografia ${index + 1}"/><div><b>${index === 0 ? "Imagem principal" : `Fotografia ${index + 1}`}</b>${image.file ? `<progress data-image-progress="${e(image.key)}" max="100" value="${image.progress}"></progress>` : ""}<small data-image-status="${e(image.key)}">${e(status)}</small></div><div class="product-image-actions"><button type="button" class="outline-button" data-action="main-product-image" data-image-key="${e(image.key)}" ${index === 0 ? "disabled" : ""}>Principal</button><button type="button" class="outline-button" data-action="remove-product-image" data-image-key="${e(image.key)}" ${image.uploading ? "disabled" : ""}>Remover</button></div></article>`;
  }).join("");
}

function renderProductImageDrafts() {
  const list = document.querySelector<HTMLElement>("#product-image-list");
  if (list) list.innerHTML = productImageDraftMarkup();
}

function clearAdminProductImages() {
  for (const image of adminProductImages) {
    image.xhr?.abort();
    if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
  }
  adminProductImages = [];
}

function loadAdminProductImages(product: Product | null) {
  clearAdminProductImages();
  const images = product ? (product.images.length ? product.images : [product.image]) : [];
  adminProductImages = images.map((url) => ({
    key: `product-image-${++nextProductImageKey}`,
    url,
    previewUrl: url,
    file: null,
    progress: 100,
    uploading: false,
    error: ""
  }));
}

function imageContentType(file: File) {
  const extension = file.name.split(".").pop()?.toLowerCase();
  const expected = extension === "jpg" || extension === "jpeg" ? "image/jpeg"
    : extension === "png" ? "image/png"
      : extension === "webp" ? "image/webp"
        : "";
  return expected && (!file.type || file.type.toLowerCase() === expected) ? expected : "";
}

function queueProductImages(files: FileList | File[]) {
  const remaining = 12 - adminProductImages.length;
  if (remaining <= 0) {
    toast("Cada produto pode ter no máximo 12 fotografias.", true);
    return;
  }
  const candidates = Array.from(files);
  let invalidCount = 0;
  for (const file of candidates.slice(0, remaining)) {
    if (!imageContentType(file) || file.size === 0 || file.size > 4 * 1024 * 1024) {
      invalidCount++;
      continue;
    }
    const previewUrl = URL.createObjectURL(file);
    adminProductImages.push({
      key: `product-image-${++nextProductImageKey}`,
      url: "",
      previewUrl,
      file,
      progress: 0,
      uploading: false,
      error: ""
    });
  }
  if (candidates.length > remaining) toast("Cada produto pode ter no máximo 12 fotografias.", true);
  if (invalidCount) toast("Alguns arquivos foram ignorados. Use JPG, JPEG, PNG ou WEBP de até 4 MB.", true);
  renderProductImageDrafts();
}

function uploadProductImage(image: ProductImageDraft) {
  if (image.url) return Promise.resolve(image.url);
  const file = image.file;
  if (!file) return Promise.reject(new Error("Selecione novamente a fotografia que falhou no envio."));
  return new Promise<string>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    image.xhr = xhr;
    image.uploading = true;
    image.error = "";
    const status = () => document.querySelector<HTMLElement>(`[data-image-status="${CSS.escape(image.key)}"]`);
    const progress = () => document.querySelector<HTMLProgressElement>(`[data-image-progress="${CSS.escape(image.key)}"]`);
    xhr.open("POST", "/api/admin/product-images");
    xhr.setRequestHeader("Content-Type", imageContentType(file));
    xhr.upload.addEventListener("progress", (event) => {
      if (!event.lengthComputable) return;
      image.progress = Math.round(event.loaded / event.total * 100);
      if (progress()) progress()!.value = image.progress;
      if (status()) status()!.textContent = `Enviando ${image.progress}%`;
    });
    xhr.addEventListener("load", () => {
      image.uploading = false;
      image.xhr = undefined;
      let result: { url?: string; error?: string };
      try {
        result = JSON.parse(xhr.responseText) as { url?: string; error?: string };
      } catch {
        image.error = "Resposta inválida do servidor.";
        renderProductImageDrafts();
        reject(new Error(image.error));
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300 || !result.url) {
        image.error = result.error || "Não foi possível enviar a fotografia.";
        renderProductImageDrafts();
        reject(new Error(image.error));
        return;
      }
      image.url = result.url;
      image.file = null;
      image.progress = 100;
      if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
      image.previewUrl = result.url;
      renderProductImageDrafts();
      resolve(result.url);
    });
    xhr.addEventListener("error", () => {
      image.uploading = false;
      image.xhr = undefined;
      image.error = "Falha de conexão ao enviar a fotografia.";
      renderProductImageDrafts();
      reject(new Error(image.error));
    });
    xhr.addEventListener("abort", () => {
      image.uploading = false;
      image.xhr = undefined;
      image.error = "Envio cancelado.";
      renderProductImageDrafts();
      reject(new Error(image.error));
    });
    xhr.send(file);
  });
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
  showPanel(`${checkoutStepsMarkup(5)}
    <div class="modal-heading"><div><span class="eyebrow dark">PAGAMENTO PIX</span><h2>Finalize seu pedido</h2></div><button class="close-button" data-action="close" aria-label="Fechar pagamento">×</button></div>
    <div class="pix-payment">
      <div class="pix-total-highlight"><span>Valor exato do pedido</span><strong>${formatMoney(order.total)}</strong></div>
      <p class="pix-payment-instructions">Abra o app do seu banco, escolha pagar com Pix e escaneie o QR Code. Confira o valor antes de confirmar. A aprovação pode levar alguns instantes.</p>
      <img class="pix-qr-image" src="data:image/png;base64,${e(pix.qrCodeBase64)}" alt="QR Code Pix do pedido ${e(order.id)}"/>
      <div class="pix-order-reference"><span>Pedido</span><b>${e(order.id)}</b></div>
      <label class="pix-copy-label" for="pix-copy-code">Pix copia e cola</label>
      <textarea id="pix-copy-code" class="pix-copy-code" readonly>${e(pix.qrCode)}</textarea>
      <button class="outline-button pix-copy-button" data-action="pix-copy">Copiar código Pix</button>
      <p class="pix-expiration">Válido até ${e(Number.isNaN(expiresAt.getTime()) ? `o vencimento informado pelo Mercado Pago` : expiresAt.toLocaleString("pt-BR"))}.</p>
      <p id="pix-payment-status" class="payment-status pix-status-pending" role="status" aria-live="polite"><span aria-hidden="true">◷</span><span><b>Aguardando pagamento.</b> Esta tela será atualizada automaticamente.</span></p>
    </div>
    <button class="button button-primary full-button" data-action="pix-check" data-order-id="${e(order.id)}">Verificar pagamento</button>`, "modal", "checkout-panel");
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
  showPanel(`${checkoutStepsMarkup(6)}<div class="order-confirmation"><span class="confirmation-icon">${approved ? "✦" : "◷"}</span><span class="eyebrow dark">${approved ? "PAGAMENTO CONFIRMADO" : failed ? "PAGAMENTO NÃO APROVADO" : "STATUS DO PAGAMENTO"}</span><h2>${title}</h2><p>Pedido <b>${e(orderId)}</b></p><div class="checkout-total"><span>Status</span><b>${e(paymentStatusLabel(paymentStatus))}</b><strong>Total</strong><strong>${formatMoney(total)}</strong></div><div class="checkout-disclaimer">${message}</div><button class="button button-primary" data-action="close">Voltar à loja</button></div>`, "modal", "checkout-panel");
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
    showPanel(`<div class="order-confirmation">${checkoutStepsMarkup(6)}<span class="confirmation-icon">✦</span><h2>Pagamento não confirmado</h2><p>Volte à loja e consulte o status do pedido no Mercado Pago.</p><button class="button button-primary" data-action="close">Voltar à loja</button></div>`, "modal", "checkout-panel");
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
    showPanel(`${checkoutStepsMarkup(6)}<div class="order-confirmation"><span class="confirmation-icon">${approved ? "✦" : "◷"}</span><span class="eyebrow dark">${approved ? "PAGAMENTO CONFIRMADO" : failed ? "PAGAMENTO NÃO APROVADO" : "STATUS DO PAGAMENTO"}</span><h2>${title}</h2><p>Pedido <b>${e(result.orderId)}</b></p><div class="checkout-total"><span>Status</span><b>${e(paymentStatusLabel(result.paymentStatus))}</b><strong>Total</strong><strong>${formatMoney(result.total)}</strong></div><div class="checkout-disclaimer">${message}</div>${!approved && !failed ? `<button class="outline-button" data-action="payment-check" data-order-id="${e(orderId)}" data-payment-id="${e(paymentId)}">Verificar novamente</button>` : ""} <button class="button button-primary" data-action="close">Voltar à loja</button></div>`, "modal", "checkout-panel");
  } catch (error) {
    showPanel(`${checkoutStepsMarkup(6)}<div class="order-confirmation"><span class="confirmation-icon">◷</span><h2>Confirmação pendente</h2><p>${e(error instanceof Error ? error.message : "Não foi possível consultar o Mercado Pago.")}</p><button class="outline-button" data-action="payment-check" data-order-id="${e(orderId)}" data-payment-id="${e(paymentId)}">Tentar novamente</button> <button class="button button-primary" data-action="close">Voltar à loja</button></div>`, "modal", "checkout-panel");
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
    if (action === "product-page" || action === "product-related") {
      event.preventDefault();
      const product = findProduct(id || "");
      if (product) navigateToProduct(product);
      return;
    }
    if (action === "product-home") {
      event.preventDefault();
      state.mobileMenuOpen = false;
      history.pushState(null, "", "/");
      render();
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    if (action === "product-home-link") {
      event.preventDefault();
      const destination = new URL(actionElement.getAttribute("href") || "/", window.location.href);
      const leavingProductPage = window.location.pathname.startsWith("/produto/");
      history.pushState(null, "", `${destination.pathname}${destination.hash}`);
      state.mobileMenuOpen = false;
      if (leavingProductPage) render();
      window.requestAnimationFrame(() => {
        if (destination.hash) document.querySelector(destination.hash)?.scrollIntoView({ behavior: "smooth" });
        else window.scrollTo({ top: 0, behavior: "smooth" });
      });
      return;
    }
    if (action === "mobile-menu") {
      state.mobileMenuOpen = !state.mobileMenuOpen;
      render();
      document.querySelector<HTMLButtonElement>(".menu-toggle")?.focus();
      return;
    }
    if (action === "mobile-nav") {
      state.mobileMenuOpen = false;
      document.querySelector("#primary-navigation")?.classList.remove("is-open");
      const menuToggle = document.querySelector<HTMLButtonElement>(".menu-toggle");
      menuToggle?.classList.remove("is-open");
      menuToggle?.setAttribute("aria-expanded", "false");
      menuToggle?.setAttribute("aria-label", "Abrir menu");
    }
    if (action === "filter-category") {
      state.selectedCategory = actionElement.dataset.category || "";
      render();
      return;
    }
    if (action === "home") { event.preventDefault(); window.scrollTo({ top: 0, behavior: "smooth" }); }
    if (action === "add" || action === "quick-add" || action === "quick-buy") {
      const product = findProduct(id || "");
      if (!product || product.stock < 1) return toast("Este produto está indisponível.", true);
      if (action === "quick-buy" && !state.paymentConfigured) {
        return toast(state.paymentConfigurationMessage || "O pagamento está temporariamente indisponível.", true);
      }
      const line = state.cart.find((item) => item.id === product.id);
      if (line && line.quantity >= product.stock) return toast("Você já adicionou todo o estoque disponível.", true);
      if (line) line.quantity++; else state.cart.push({ id: product.id, quantity: 1 });
      persistCart(); toast("Adicionado ao carrinho.");
      if (action === "quick-buy") openCheckout();
    }
    if (action === "product-image") {
      const product = productForCurrentRoute();
      if (product) selectProductImage(product, Number(actionElement.dataset.index));
    }
    if (action === "product-quantity") {
      const product = productForCurrentRoute();
      const input = document.querySelector<HTMLInputElement>("#product-quantity");
      if (!product || !input || product.stock < 1) return;
      const current = Math.max(1, Number(input.value) || 1);
      const next = Math.max(1, Math.min(product.stock, current + Number(actionElement.dataset.delta || 0)));
      input.value = String(next);
    }
    if (action === "product-add" || action === "product-buy") {
      const product = findProduct(id || "");
      if (!product) return toast("Este produto não está disponível.", true);
      if (action === "product-buy" && !state.paymentConfigured) {
        return toast(state.paymentConfigurationMessage || "O pagamento está temporariamente indisponível.", true);
      }
      const quantity = Number(document.querySelector<HTMLInputElement>("#product-quantity")?.value || "1");
      const previousCart = cartSignature();
      addProductToCart(product, quantity);
      if (action === "product-buy" && cartSignature() !== previousCart) openCheckout();
    }
    if (action === "product-gallery") openProductGallery(id || "");
    if (action === "gallery-image") selectGalleryImage(id || "", Number(actionElement.dataset.index));
    if (action === "gallery-step") {
      const currentIndex = Number(document.querySelector<HTMLImageElement>("#gallery-main-image")?.dataset.index || 0);
      selectGalleryImage(id || "", currentIndex + Number(actionElement.dataset.delta || 0));
    }
    if (action === "cart") openCart();
    if (action === "close" || action === "close-overlay") {
      if (state.editingProduct) {
        state.editingProduct = null;
        clearAdminProductImages();
      }
      closePanel();
    }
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
      actionElement.textContent = "Código Pix copiado";
      actionElement.classList.add("is-copied");
      window.setTimeout(() => {
        if (actionElement.isConnected) {
          actionElement.textContent = "Copiar código Pix";
          actionElement.classList.remove("is-copied");
        }
      }, 2500);
      toast("Código Pix copiado.");
    }
    if (action === "legal") {
      const privacyNotice = "Para processar um pedido, a loja utiliza os dados de contato, endereço e itens informados no checkout. O CPF/CNPJ é enviado ao Mercado Pago para processar o pagamento Pix e não é armazenado pela loja. O CEP é consultado no serviço ViaCEP. Os dados de pagamento são processados pelo Mercado Pago. O canal de privacidade, os prazos de retenção e a política completa da loja ainda precisam ser definidos pelo responsável.";
      const termsNotice = "Os produtos, preços, estoque e descrições são os apresentados no catálogo no momento da compra. O total, o cupom validado e as condições de entrega são exibidos no checkout antes da confirmação. Quando disponível, o pagamento é processado via Pix pelo Mercado Pago; o status do pedido depende da confirmação do provedor.";
      const isPrivacy = actionElement.dataset.policy === "privacy";
      showPanel(`<div class="modal-heading"><div><span class="eyebrow dark">COMPRA CERTA</span><h2>${isPrivacy ? "Privacidade" : "Condições de compra"}</h2></div><button class="close-button" data-action="close" aria-label="Fechar">×</button></div><p class="legal-notice">${e(isPrivacy ? privacyNotice : termsNotice)}</p>`);
    }
    if (action === "admin") await openAdmin();
    if (action === "admin-tab") {
      state.adminTab = actionElement.dataset.tab as typeof state.adminTab;
      state.editingProduct = null;
      clearAdminProductImages();
      renderAdmin();
    }
    if (action === "marketing-image") {
      state.marketingImageIndex = Number(actionElement.dataset.index || 0);
      renderAdmin();
    }
    if (action === "download-marketing-art") {
      const canvas = document.querySelector<HTMLCanvasElement>("#marketing-art-canvas");
      const product = state.adminData?.products.find((item) => item.id === state.marketingProductId);
      if (!canvas || !product) throw new Error("Selecione um produto antes de baixar a arte.");
      const image = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("O navegador não conseguiu exportar a arte PNG.")), "image/png");
      });
      const downloadUrl = URL.createObjectURL(image);
      const link = document.createElement("a");
      link.href = downloadUrl;
      link.download = `compra-certa-${slugify(product.name)}.png`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
      toast("Arte promocional baixada em PNG.");
    }
    if (action === "copy-marketing-caption") {
      const caption = document.querySelector<HTMLTextAreaElement>("#marketing-caption")?.value;
      if (!caption) throw new Error("A legenda ainda não está disponível.");
      if (!navigator.clipboard?.writeText) throw new Error("Seu navegador não permite copiar a legenda automaticamente.");
      await navigator.clipboard.writeText(caption);
      toast("Legenda copiada.");
    }
    if (action === "open-tiktok") {
      const confirmed = window.confirm("A arte não será publicada automaticamente. Você autoriza abrir o TikTok para anexar a imagem baixada, colar a legenda e confirmar a publicação manualmente?");
      if (!confirmed) return;
      const opened = window.open("https://www.tiktok.com/upload?lang=pt-BR", "_blank");
      if (!opened) throw new Error("O navegador bloqueou a abertura do TikTok. Permita pop-ups e tente novamente.");
      opened.opener = null;
      toast("TikTok aberto. Anexe a arte PNG e revise a legenda antes de publicar.");
    }
    if (action === "new-product") {
      state.editingProduct = { id: "", name: "", category: PRODUCT_CATEGORIES[0], description: "", price: 0, compareAt: null, stock: 0, image: "", images: [], active: true, badge: "" };
      loadAdminProductImages(null);
      renderAdmin();
    }
    if (action === "edit-product") {
      const product = state.adminData?.products.find((item) => item.id === id);
      if (product) {
        state.editingProduct = { ...product };
        loadAdminProductImages(product);
        renderAdmin();
      }
    }
    if (action === "cancel-product") {
      state.editingProduct = null;
      clearAdminProductImages();
      renderAdmin();
    }
    if (action === "choose-product-images") {
      document.querySelector<HTMLInputElement>("#product-image-files")?.click();
    }
    if (action === "main-product-image") {
      const index = adminProductImages.findIndex((image) => image.key === actionElement.dataset.imageKey);
      if (index > 0) {
        adminProductImages.unshift(...adminProductImages.splice(index, 1));
        renderProductImageDrafts();
      }
    }
    if (action === "remove-product-image") {
      const index = adminProductImages.findIndex((image) => image.key === actionElement.dataset.imageKey);
      if (index >= 0 && !adminProductImages[index].uploading) {
        const [removed] = adminProductImages.splice(index, 1);
        if (removed.previewUrl.startsWith("blob:")) URL.revokeObjectURL(removed.previewUrl);
        renderProductImageDrafts();
      }
    }
    if (action === "archive-product" || action === "delete-product") {
      const product = state.adminData?.products.find((item) => item.id === id);
      if (!product) return;
      const deleting = action === "delete-product";
      const confirmed = window.confirm(deleting
        ? `Excluir permanentemente "${product.name}" do catálogo? Os dados históricos dos pedidos serão mantidos.`
        : `Arquivar "${product.name}" e removê-lo da vitrine? Pedidos e registros financeiros serão preservados.`);
      if (!confirmed) return;
      const result = await api<{ action: "archived" | "deleted" }>(
        `/api/admin/products/${encodeURIComponent(product.id)}`,
        { method: "DELETE" }
      );
      const [store, adminData] = await Promise.all([
        api<StoreData>("/api/store"),
        api<AdminData>("/api/admin/data")
      ]);
      state.products = store.products;
      state.adminData = adminData;
      render();
      renderAdmin();
      toast(result.action === "deleted" ? "Produto excluído permanentemente." : "Produto arquivado e removido da vitrine.");
    }
    if (action === "admin-logout") {
      await api("/api/admin/logout", { method: "POST", body: "{}" });
      state.adminAuthenticated = false;
      state.adminData = null;
      state.editingProduct = null;
      clearAdminProductImages();
      closePanel();
      toast("Sessão encerrada.");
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
  if (target instanceof HTMLInputElement && target.id === "product-image-files") {
    if (target.files) queueProductImages(target.files);
    target.value = "";
    return;
  }
  if (target.id === "product-quantity") {
    const product = productForCurrentRoute();
    if (product) {
      const quantity = Number(target.value);
      const bounded = Math.max(1, Math.min(product.stock, Number.isFinite(quantity) ? Math.floor(quantity) : 1));
      if (quantity !== bounded) toast(`Quantidade ajustada ao estoque disponível (${product.stock}).`, true);
      target.value = String(bounded);
    }
  }
  if (target.name === "shipping") {
    state.selectedShipping = Number(target.value);
    updateCheckoutTotal();
  }
  if (target.id === "marketing-product") {
    state.marketingProductId = target.value;
    state.marketingImageIndex = 0;
    renderAdmin();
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
  if (target.id === "admin-product-search") {
    state.adminProductSearch = target.value;
    const list = document.querySelector<HTMLElement>(".admin-product-list");
    if (list) list.innerHTML = adminProductRowsMarkup(state.adminData?.products || []);
  }
  if (target.id === "search-input") {
    state.search = target.value;
    const cursor = target.selectionStart;
    if (window.location.pathname.startsWith("/produto/")) {
      history.pushState(null, "", "/#colecao");
      state.mobileMenuOpen = false;
    }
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
      message.textContent = "Informe um cupom válido, se tiver.";
      message.classList.remove("field-hint-error");
    }
    updateCheckoutTotal();
  }
});

app.addEventListener("dragover", (event) => {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-product-image-dropzone]") : null;
  if (!target) return;
  event.preventDefault();
  target.classList.add("is-dragging");
});

app.addEventListener("dragleave", (event) => {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-product-image-dropzone]") : null;
  if (target && (!event.relatedTarget || !target.contains(event.relatedTarget as Node))) {
    target.classList.remove("is-dragging");
  }
});

app.addEventListener("drop", (event) => {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-product-image-dropzone]") : null;
  if (!target) return;
  event.preventDefault();
  target.classList.remove("is-dragging");
  if (event.dataTransfer?.files) queueProductImages(event.dataTransfer.files);
});

app.addEventListener("keydown", (event) => {
  const target = event.target as HTMLInputElement;
  if (event.key === "Escape" && state.mobileMenuOpen) {
    state.mobileMenuOpen = false;
    render();
    document.querySelector<HTMLButtonElement>(".menu-toggle")?.focus();
    return;
  }
  if (target.id === "coupon-code" && event.key === "Enter") {
    event.preventDefault();
    document.querySelector<HTMLButtonElement>('[data-action="apply-coupon"]')?.click();
  }
  if (target.id === "search-input" && event.key === "Enter") {
    event.preventDefault();
    if (window.location.pathname !== "/") {
      history.pushState(null, "", "/#colecao");
      state.mobileMenuOpen = false;
      render();
    }
    window.requestAnimationFrame(() => document.querySelector("#colecao")?.scrollIntoView({ behavior: "smooth" }));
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
      const formButtons = Array.from(form.querySelectorAll<HTMLButtonElement>("button"));
      formButtons.forEach((button) => { button.disabled = true; });
      form.setAttribute("aria-busy", "true");
      try {
        const values = Object.fromEntries(new FormData(form).entries());
        const price = parsePriceInput(values.price);
        const compareAt = String(values.compareAt || "").trim() ? parsePriceInput(values.compareAt) : null;
        if (price === null || (String(values.compareAt || "").trim() && compareAt === null)) {
          toast("Informe preços válidos. Use vírgula ou ponto para os centavos.", true);
          return;
        }
        if (adminProductImages.length < 1 || adminProductImages.length > 12) {
          toast("Adicione de 1 a 12 fotografias ao produto.", true);
          return;
        }
        for (const image of adminProductImages) await uploadProductImage(image);
        const images = adminProductImages.map((image) => image.url);
        const active = form.querySelector<HTMLInputElement>('input[name="active"]')?.checked ?? false;
        const product = {
          ...values,
          id: String(values.id || ""),
          image: images[0] || "",
          images,
          active,
          price,
          compareAt,
          stock: Number(values.stock)
        };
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
        clearAdminProductImages();
        state.editingProduct = null;
        render();
        renderAdmin();
        toast("Produto salvo.");
      } finally {
        submittingProductForms.delete(form);
        form.removeAttribute("aria-busy");
        formButtons.forEach((button) => {
          if (button.isConnected) button.disabled = false;
        });
      }
    }
    if (formId === "checkout-form") {
      const values = Object.fromEntries(new FormData(form).entries());
      const shipping = state.shippingOptions[state.selectedShipping];
      const submitButton = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (submitButton?.disabled) return;
      const submitLabel = submitButton?.innerHTML || "";
      if (submitButton) {
        submitButton.disabled = true;
        submitButton.innerHTML = '<span class="checkout-spinner" aria-hidden="true"></span> Processando pedido…';
        submitButton.setAttribute("aria-busy", "true");
      }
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
          updateCartIndicators();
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
          showPanel(`${checkoutStepsMarkup(6)}<div class="order-confirmation"><span class="confirmation-icon">◷</span><h2>Pagamento em atualização</h2><p>Pedido <b>${e(result.order.id)}</b></p><p id="pix-payment-status" class="payment-status">${e(paymentStatusLabel(result.order.paymentStatus))}</p><button class="outline-button" data-action="pix-check" data-order-id="${e(result.order.id)}">Verificar pagamento</button> <button class="button button-primary" data-action="close">Voltar à loja</button></div>`, "modal", "checkout-panel");
          pixPaymentPollTimer = window.setInterval(() => void refreshPixPayment(result.order.id), 5000);
          return;
        }
        state.cart = [];
        state.shippingOptions = [];
        localStorage.removeItem("casa-cart");
        clearCheckoutAttempt();
        updateCartIndicators();
        showPixPayment(result.order, result.pix);
      } catch (error) {
        if (submitButton) {
          submitButton.disabled = false;
          submitButton.innerHTML = submitLabel;
          submitButton.removeAttribute("aria-busy");
        }
        throw error;
      }
    }
  } catch (error) {
    toast(error instanceof Error ? error.message : "Não foi possível concluir a solicitação.", true);
  }
});

window.addEventListener("popstate", () => {
  state.mobileMenuOpen = false;
  closePanel();
  render();
  if (window.location.hash) {
    window.requestAnimationFrame(() => {
      const targetId = window.location.hash.slice(1);
      document.getElementById(targetId)?.scrollIntoView();
    });
  }
});

async function boot() {
  try {
    const data = await api<StoreData>("/api/store");
    state.products = data.products;
    state.paymentConfigured = data.paymentConfigured;
    state.paymentConfigurationMessage = data.paymentConfigurationMessage;
    const availableProducts = new Map(data.products.map((product) => [product.id, product]));
    state.cart = state.cart.flatMap((line) => {
      const product = availableProducts.get(line.id);
      if (!product || product.stock < 1) return [];
      return [{ ...line, quantity: Math.min(line.quantity, product.stock) }];
    });
    localStorage.setItem("casa-cart", JSON.stringify(state.cart));
    render();
    if (new URLSearchParams(window.location.search).get("payment_return") === "mercadopago") {
      const params = new URLSearchParams(window.location.search);
      await showMercadoPagoReturn(params.get("external_reference") || "", params.get("payment_id") || params.get("collection_id") || "");
    }
  } catch (error) {
    app.innerHTML = `<main class="load-error"><h1>COMPRA CERTA</h1><p>${e(error instanceof Error ? error.message : "API indisponível.")}</p><p>Inicie o projeto com <code>npm run dev</code>.</p></main>`;
  }
}

boot();
