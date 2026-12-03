import assert from "node:assert/strict";
import test from "node:test";
import { isValidCpf, isValidCnpj, isValidTaxId } from "./tax-id.mjs";

test("CPF validation checks both verifier digits and rejects repeated digits", () => {
  assert.equal(isValidCpf("529.982.247-25"), true);
  assert.equal(isValidCpf("52998224724"), false);
  assert.equal(isValidCpf("11111111111"), false);
});

test("CNPJ validation checks both verifier digits and rejects repeated digits", () => {
  assert.equal(isValidCnpj("11.222.333/0001-81"), true);
  assert.equal(isValidCnpj("11222333000180"), false);
  assert.equal(isValidCnpj("11111111111111"), false);
});

test("tax ID validation accepts only valid CPF or CNPJ values", () => {
  assert.equal(isValidTaxId("52998224725"), true);
  assert.equal(isValidTaxId("11222333000181"), true);
  assert.equal(isValidTaxId("12345678901"), false);
  assert.equal(isValidTaxId("12345678901234"), false);
});
