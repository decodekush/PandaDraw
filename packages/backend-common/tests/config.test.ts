import { describe, expect, it } from "vitest";
import {
  HTTP_PORT,
  JWT_SECRET,
  SNAPSHOT_INTERVAL_OPS,
  WS_PORT,
} from "../src/index";

describe("@repo/backend-common config", () => {
  it("exposes valid numeric ports and non-empty JWT secret fallback", () => {
    expect(HTTP_PORT).toBeGreaterThan(0);
    expect(WS_PORT).toBeGreaterThan(0);
    expect(SNAPSHOT_INTERVAL_OPS).toBeGreaterThan(0);
    expect(typeof JWT_SECRET).toBe("string");
    expect(JWT_SECRET.length).toBeGreaterThan(8);
  });
});
