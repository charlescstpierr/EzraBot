import { expect, test } from "@playwright/test";
import { usdMicros, usdText } from "../src/governance/usd";

test("un plafond en dollars se lit au micro-dollar près, se relit à l’identique, et refuse une valeur négative, illisible, trop précise ou trop grande", () => {
  // Read to the micro-dollar, with a point or a comma.
  expect(usdMicros("2.50")).toBe(2_500_000);
  expect(usdMicros("2,5")).toBe(2_500_000);
  expect(usdMicros(" 0.000001 ")).toBe(1);
  expect(usdMicros("")).toBeNull();
  expect(usdMicros("8999999999.999999")).toBe(8_999_999_999_999_999);

  // A shown ceiling reads back the same, up to the largest exact integer.
  for (const micros of [0, 1, 2_500_000, 8_999_999_999_999_999, Number.MAX_SAFE_INTEGER])
    expect(usdMicros(usdText(micros))).toBe(micros);
  expect(usdText(8_999_999_999_999_999)).toBe("8999999999.999999");
  expect(usdText(2_500_000)).toBe("2.5");

  for (const raw of ["1.0000001", "-1", "abc", "9007199254.740992"])
    expect(() => usdMicros(raw)).toThrow(/plafond en dollars/);
});
