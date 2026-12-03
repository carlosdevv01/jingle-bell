function digits(value) {
  return String(value || "").replace(/\D/g, "");
}

function hasValidCheckDigits(value, weights) {
  let sum = 0;
  for (let index = 0; index < weights.length; index += 1) {
    sum += Number(value[index]) * weights[index];
  }
  const remainder = sum % 11;
  return Number(value[weights.length]) === (remainder < 2 ? 0 : 11 - remainder);
}

export function isValidCpf(value) {
  const cpf = digits(value);
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  return hasValidCheckDigits(cpf, [10, 9, 8, 7, 6, 5, 4, 3, 2]) &&
    hasValidCheckDigits(cpf, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
}

export function isValidCnpj(value) {
  const cnpj = digits(value);
  if (!/^\d{14}$/.test(cnpj) || /^(\d)\1{13}$/.test(cnpj)) return false;
  return hasValidCheckDigits(cnpj, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) &&
    hasValidCheckDigits(cnpj, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
}

export function isValidTaxId(value) {
  const taxId = digits(value);
  return taxId.length === 11 ? isValidCpf(taxId) : taxId.length === 14 && isValidCnpj(taxId);
}
