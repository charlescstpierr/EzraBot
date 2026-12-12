import { expect, test } from "@playwright/test";
import { usdMicros, usdText } from "../src/governance/usd";

test("un plafond en dollars se lit au micro-dollar près, avec un point ou une virgule", () => {
  expect(usdMicros("2.50")).toBe(2_500_000);
  expect(usdMicros("2,5")).toBe(2_500_000);
  expect(usdMicros(" 0.000001 ")).toBe(1);
  expect(usdMicros("")).toBeNull();
  expect(usdMicros("8999999999.999999")).toBe(8_999_999_999_999_999);
});

test("un plafond affiché se relit à l’identique, jusqu’au plus grand entier exact", () => {
  for (const micros of [0, 1, 2_500_000, 8_999_999_999_999_999, Number.MAX_SAFE_INTEGER])
    expect(usdMicros(usdText(micros))).toBe(micros);
  expect(usdText(8_999_999_999_999_999)).toBe("8999999999.999999");
  expect(usdText(2_500_000)).toBe("2.5");
});

test("un plafond négatif, illisible, trop précis ou trop grand est refusé", () => {
  for (const raw of ["1.0000001", "-1", "abc", "9007199254.740992"])
    expect(() => usdMicros(raw)).toThrow(/plafond en dollars/);
});
