import { describe, expect, it } from "vitest";
import { CreateRoomSchema, CreateUserSchema, SignInSchema } from "../src/types";

describe("@repo/common validation schemas", () => {
  it("accepts and trims valid signup payloads", () => {
    const res = CreateUserSchema.safeParse({
      username: "  alice@pandadraw.dev  ",
      password: "strong-password",
      name: "  Alice  ",
    });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.username).toBe("alice@pandadraw.dev");
      expect(res.data.name).toBe("Alice");
    }
  });

  it("rejects short passwords and short usernames", () => {
    expect(
      CreateUserSchema.safeParse({
        username: "ab",
        password: "123",
        name: "A",
      }).success
    ).toBe(false);

    expect(
      SignInSchema.safeParse({
        username: "alice",
        password: "123",
      }).success
    ).toBe(false);
  });

  it("enforces safe room slug characters", () => {
    expect(CreateRoomSchema.safeParse({ name: "sprint-review_01" }).success).toBe(
      true
    );
    expect(CreateRoomSchema.safeParse({ name: "room with spaces" }).success).toBe(
      false
    );
    expect(CreateRoomSchema.safeParse({ name: "../escape" }).success).toBe(
      false
    );
  });
});
