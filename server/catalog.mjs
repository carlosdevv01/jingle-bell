function product(id, name, category, description, price, photoCount) {
  const images = Array.from({ length: photoCount }, (_, index) =>
    `/images/products/${id}-${String(index + 1).padStart(2, "0")}.webp`
  );
  return {
    id,
    name,
    category,
    description,
    price,
    compareAt: null,
    stock: 40,
    image: images[0],
    images,
    badge: "",
    active: true
  };
}

export const catalogProducts = [
  product("arvore-bello-210m-1200", "Árvore de Natal 2,10 m Cheia 1.200 Galhos Luxo Base Metálica Bello Festas Verde", "Árvores de Natal", "Árvore verde de 2,10 m com 1.200 galhos e base metálica.", 179.99, 5),
  product("arvore-bello-240m-1400", "Árvore de Natal 2,40 m Cheia 1.400 Galhos Luxo Base Metálica Bello Festas Verde", "Árvores de Natal", "Árvore verde de 2,40 m com 1.400 galhos e base metálica.", 299.99, 4),
  product("arvore-pompom-180m-400", "Árvore de Natal Nevada Pinheiro Pompom 1,80 m Base Metálica 400 Galhos Luxo Bello Festas Pompom Nevada", "Árvores de Natal", "Árvore nevada tipo pompom de 1,80 m com 400 galhos e base metálica.", 279.99, 5),
  product("arvore-pompom-150m-210", "Árvore de Natal Nevada Pinheiro Pompom 1,50 m Base Metálica 210 Galhos Luxo Bello Festas Pompom Nevada", "Árvores de Natal", "Árvore nevada tipo pompom de 1,50 m com 210 galhos e base metálica.", 149.99, 5),
  product("arvore-laponia-210m-1000", "Árvore de Natal Nevada Flocada 2,10 m Pinheiro 1.000 Galhos Luxo Lapônia Fiesta Party Festa", "Árvores de Natal", "Árvore nevada flocada de 2,10 m com 1.000 galhos.", 199.99, 6),
  product("arvore-neve-210m-1062", "Árvore de Natal Luxo Pinheiro Neve 2,10 m 1.062 Galhos Cor Nevada", "Árvores de Natal", "Pinheiro de neve de 2,10 m com 1.062 galhos na cor Nevada.", 299.99, 3),
  product("kit-bolas-101-estrela", "Kit Bolas de Natal Decoração Árvore com Estrela 101 Peças", "Bolas e enfeites", "Kit com 101 peças para decorar a árvore, incluindo estrela.", 59.99, 5),
  product("kit-enfeites-101", "Kit 101 Enfeites Natalinos e Bolas para Árvore de Natal", "Bolas e enfeites", "Kit com 101 enfeites e bolas para decoração natalina.", 69.99, 3),
  product("kit-bolas-36-5cm", "Kit 36 Bolas Natalinas 5 cm para Decoração de Árvore de Natal", "Bolas e enfeites", "Kit com 36 bolas natalinas de 5 cm.", 19.99, 4),
  product("kit-bolas-30-6cm", "Kit 30 Peças Bolas de Natal Mistas para Decoração 6 cm", "Bolas e enfeites", "Kit com 30 bolas mistas de 6 cm para decoração.", 49.99, 3),
  product("cascata-led-10m-400", "Cascata LED 10 m 400 LEDs Branco Quente Natal", "Pisca-piscas", "Cascata natalina de 10 m com 400 LEDs branco quente.", 29.99, 5),
  product("piscapisca-100m-800", "Pisca-pisca 800 LEDs 100 m Branco Quente 8 Funções 220 V Natal", "Pisca-piscas", "Cordão luminoso de 100 m com 800 LEDs, 8 funções e alimentação 220 V.", 79.99, 2),
  product("luzes-50m-500-quente", "Luzes Natalinas 50 m 500 LEDs Branco Quente", "Pisca-piscas", "Cordão natalino de 50 m com 500 LEDs branco quente.", 45.99, 2),
  product("piscapisca-50m-500-branco", "Pisca-pisca Natalino 500 LEDs Brancos 50 m", "Pisca-piscas", "Cordão natalino com 500 LEDs brancos em 50 m.", 39.99, 3),
  product("guirlanda-mandala-feliz", "Guirlanda de Natal Enfeite Natalino Mandala Feliz Natal", "Guirlandas", "Guirlanda natalina decorativa em formato mandala.", 9.99, 2),
  product("guirlanda-feliz-natal", "Guirlanda de Natal Feliz Natal", "Guirlandas", "Guirlanda decorativa com mensagem Feliz Natal.", 29.99, 2),
  product("guirlanda-tricotin-estrela", "Guirlanda Feliz Natal 28,5 x 27,5 cm Modelo Estrela em Tricotin", "Guirlandas", "Guirlanda em formato de estrela com 28,5 x 27,5 cm.", 99.99, 1),
  product("guirlanda-30cm-luxo", "Guirlanda de Natal para Porta Grande 30 cm Enfeite Luxo", "Guirlandas", "Guirlanda decorativa para porta com 30 cm.", 49.99, 3)
];
