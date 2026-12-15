import { describe, expect, it } from "vitest";
import {
  BalanceResponseSchema,
  ServiceInfoSchema,
  StatusResponseSchema,
} from "./vpnService.ts";
import fixture from "../../.claude/skills/run-gnosis-vpn-app/fixture.json";

// An invalid skill fixture fails silently in the browser (stuck on Initialization), so catch the rot here.
describe("run-gnosis-vpn-app skill fixture", () => {
  it("matches the app's schemas", () => {
    const cached = fixture.cached_state;
    expect(StatusResponseSchema.safeParse(cached.status.Ok).error)
      .toBeUndefined();
    expect(BalanceResponseSchema.safeParse(cached.balance.Ok).error)
      .toBeUndefined();
    expect(ServiceInfoSchema.safeParse(cached.service_info).error)
      .toBeUndefined();
  });
});
