import { expect, it } from "vitest";
import { acceptsDevToken } from "../../dev-proxy";

it("does not inject development credentials into anonymous or watch-only guest requests", () => {
  for (const path of ["pack-shares/redeem", "watch/redeem", "watch/status"]) {
    for (const suffix of ["", "/", "?v=1", "/?v=1"]) {
      expect(acceptsDevToken("/api/v1/" + path + suffix)).toBe(false);
    }
  }
  expect(acceptsDevToken("/api/v1/instances/example/pack-shares")).toBe(true);
  expect(acceptsDevToken("/api/v1/meta")).toBe(true);
});
