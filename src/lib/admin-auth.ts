/** Admin auth for Cloudflare Workers (WebCrypto only, no Node deps). */

export const SESSION_COOKIE = "admin_session";
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const GRANT_COOKIE = "admin_otp";
export const GRANT_TTL_MS = 10 * 60 * 1000;
// Workers rejects PBKDF2 iteration counts above 100000 (NotSupportedError)
// while Node allows more. Stay at the cap so hashes verify everywhere; do not
// raise without a runtime check.
export const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const MIN_PASSWORD_LEN = 12;

function getCrypto(): Crypto {
  const c = globalThis.crypto;
  if (!c?.subtle || !c.getRandomValues) {
    throw new Error("WebCrypto is required for admin auth");
  }
  return c;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function hashPassword(
  password: string,
  saltHex?: string,
): Promise<{ hash: string; salt: string }> {
  const c = getCrypto();
  const salt = saltHex ? hexToBytes(saltHex) : c.getRandomValues(new Uint8Array(SALT_BYTES));
  const key = await c.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await c.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS },
    key,
    HASH_BYTES * 8,
  );
  return { hash: bytesToHex(new Uint8Array(bits)), salt: bytesToHex(salt) };
}

export async function verifyPassword(
  password: string,
  saltHex: string,
  expectedHashHex: string,
): Promise<boolean> {
  try {
    const { hash } = await hashPassword(password, saltHex);
    return timingSafeEqualHex(hash, expectedHashHex);
  } catch (error) {
    // Never fail open — but never fail silently either: a crypto outage
    // (e.g. unsupported params) would otherwise masquerade as wrong passwords.
    console.error("Admin password verification error:", error);
    return false;
  }
}

/** Constant-time hex comparison to avoid timing leaks. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function newSessionToken(): string {
  const c = getCrypto();
  return bytesToHex(c.getRandomValues(new Uint8Array(32)));
}

export async function sha256Hex(input: string): Promise<string> {
  const c = getCrypto();
  const digest = await c.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/** Keyed hash for low-entropy secrets (OTP codes) so a DB leak can't be brute-forced offline. */
export async function hmacSha256Hex(secret: string, input: string): Promise<string> {
  const c = getCrypto();
  const key = await c.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await c.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(input) as BufferSource,
  );
  return bytesToHex(new Uint8Array(signature));
}

export function validateNewPassword(password: unknown): password is string {
  return (
    typeof password === "string" && password.length >= MIN_PASSWORD_LEN && password.length <= 256
  );
}

export const PASSWORD_POLICY_MESSAGE = `Password must be ${MIN_PASSWORD_LEN}–256 characters.`;

/** Normalize usernames: lowercase, trimmed, strict charset. */
export function normalizeUsername(username: unknown): string | null {
  if (typeof username !== "string") return null;
  const v = username.trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(v)) return null;
  return v;
}

export function getSessionTokenFromCookie(request: Request): string | null {
  return getCookieToken(request, SESSION_COOKIE);
}

export function buildSessionCookie(token: string, secure: boolean): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function buildClearedSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

function getCookieToken(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    const value = part
      .slice(idx + 1)
      .trim()
      .replace(/^"|"$/g, "");
    // Keep scanning on a malformed duplicate rather than giving up: a stale or
    // forged cookie for the same name must not shadow a later valid one.
    if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  }
  return null;
}

export function getGrantTokenFromCookie(request: Request): string | null {
  return getCookieToken(request, GRANT_COOKIE);
}

export function buildGrantCookie(token: string, secure: boolean): string {
  const maxAge = Math.floor(GRANT_TTL_MS / 1000);
  return `${GRANT_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function buildClearedGrantCookie(secure: boolean): string {
  return `${GRANT_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

/**
 * 6-digit numeric code from a CSPRNG (leading zeros preserved).
 * Rejection sampling keeps the distribution uniform: 2^32 is not a multiple
 * of 10^6, so a bare modulo would favor low codes.
 */
export function newOtpCode(): string {
  const crypto = getCrypto();
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const n = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    if (n < 4294000000) return String(n % 1_000_000).padStart(6, "0");
  }
}

export function isOtpCode(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{6}$/.test(value);
}

export function isSecureRequest(request: Request): boolean {
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Same-origin check for cookie-authenticated requests (CSRF defence in depth
 * on top of SameSite=Lax). If Origin is present it is authoritative and is
 * never overridden by a same-host Referer. State-changing methods must present
 * a same-host Origin (browsers always send it); safe methods may omit it for
 * curl/programmatic reads.
 */
export function isAllowedAdminOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  const mutating = !["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase());
  // If Origin is present it is authoritative; never fall back to Referer when
  // a cross-origin Origin was explicitly supplied.
  if (!origin && !referer) return !mutating;
  try {
    const host = new URL(request.url).host;
    if (origin) return new URL(origin).host === host;
    if (referer) return new URL(referer).host === host;
    return !mutating;
  } catch {
    return false;
  }
}
