import { describe, expect, it } from "vitest";
import {
  buildSessionCookie,
  getSessionTokenFromCookie,
  hashPassword,
  hmacSha256Hex,
  isAllowedAdminOrigin,
  isOtpCode,
  newOtpCode,
  normalizeUsername,
  PBKDF2_ITERATIONS,
  timingSafeEqualHex,
  validateNewPassword,
  verifyPassword,
} from "@/lib/admin-auth";

describe("admin-auth", () => {
  it("stays within the Cloudflare Workers PBKDF2 cap (100k iterations)", () => {
    // Production workerd throws NotSupportedError above 100000, which turns
    // every login into a 401. This test fails the build before that recurs.
    expect(PBKDF2_ITERATIONS).toBeLessThanOrEqual(100_000);
  });
  it("hashes and verifies passwords with salt", async () => {
    const { hash, salt } = await hashPassword("supersecret-password-123");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    expect(await verifyPassword("supersecret-password-123", salt, hash)).toBe(true);
    expect(await verifyPassword("wrong-password-12345", salt, hash)).toBe(false);
  });

  it("compares in constant time shape", () => {
    expect(timingSafeEqualHex("ab", "ab")).toBe(true);
    expect(timingSafeEqualHex("ab", "ac")).toBe(false);
    expect(timingSafeEqualHex("ab", "abc")).toBe(false);
  });

  it("normalizes usernames strictly", () => {
    expect(normalizeUsername(" Divyansh_99 ")).toBe("divyansh_99");
    expect(normalizeUsername("ab")).toBeNull();
    expect(normalizeUsername("bad name!")).toBeNull();
  });

  it("enforces a 12-char password policy", () => {
    expect(validateNewPassword("short")).toBe(false);
    expect(validateNewPassword("long-enough-password")).toBe(true);
  });

  it("parses only well-formed session cookies", () => {
    const token = "a".repeat(64);
    const req = new Request("https://example.com/", {
      headers: { cookie: `other=1; admin_session=${token}` },
    });
    expect(getSessionTokenFromCookie(req)).toBe(token);
    const bad = new Request("https://example.com/", { headers: { cookie: "admin_session=xyz" } });
    expect(getSessionTokenFromCookie(bad)).toBeNull();
  });

  it("builds httpOnly Lax cookies and checks origins", () => {
    const cookie = buildSessionCookie("a".repeat(64), true);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");
    const same = new Request("https://example.com/api/admin/items", {
      headers: { origin: "https://example.com" },
    });
    expect(isAllowedAdminOrigin(same)).toBe(true);
    const cross = new Request("https://example.com/api/admin/items", {
      headers: { origin: "https://evil.com" },
    });
    expect(isAllowedAdminOrigin(cross)).toBe(false);
  });

  it("requires an origin on state-changing methods but allows omitted on safe reads", () => {
    const bare = (method: string) => new Request("https://example.com/api/admin/items", { method });
    expect(isAllowedAdminOrigin(bare("GET"))).toBe(true);
    expect(isAllowedAdminOrigin(bare("HEAD"))).toBe(true);
    expect(isAllowedAdminOrigin(bare("POST"))).toBe(false);
    expect(isAllowedAdminOrigin(bare("PUT"))).toBe(false);
    expect(isAllowedAdminOrigin(bare("DELETE"))).toBe(false);

    const sameOriginPost = new Request("https://example.com/api/admin/items", {
      method: "POST",
      headers: { origin: "https://example.com" },
    });
    expect(isAllowedAdminOrigin(sameOriginPost)).toBe(true);
  });

  it("trusts a present Origin over a same-host Referer", () => {
    const crossOrigin = new Request("https://example.com/api/admin/items", {
      method: "POST",
      headers: {
        origin: "https://evil.com",
        referer: "https://example.com/admin",
      },
    });
    expect(isAllowedAdminOrigin(crossOrigin)).toBe(false);
  });

  it("keyed OTP hashes incorporate both the secret and input", async () => {
    const a = await hmacSha256Hex("secret-a", "otp:1:123456");
    const b = await hmacSha256Hex("secret-a", "otp:1:123456");
    const otherSecret = await hmacSha256Hex("secret-b", "otp:1:123456");
    const otherCode = await hmacSha256Hex("secret-a", "otp:1:654321");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
    expect(otherSecret).not.toBe(a);
    expect(otherCode).not.toBe(a);
  });

  it("generates uniform 6-digit codes", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const code = newOtpCode();
      expect(isOtpCode(code)).toBe(true);
      seen.add(code);
    }
    // CSPRNG output must vary across samples.
    expect(seen.size).toBeGreaterThan(150);
    expect(isOtpCode("12345")).toBe(false);
    expect(isOtpCode("abcdef")).toBe(false);
  });
});
