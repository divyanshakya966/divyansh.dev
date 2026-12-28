import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { site } from "./lib/site";
import {
  CONTENT_KINDS,
  SEEDS,
  isContentKind,
  isLiveRow,
  rowToContentItem,
  sortContent,
  validateContentInput,
  type ContentItem,
  type ContentKind,
} from "./lib/content";
import {
  DEFAULT_SETTINGS,
  isSettingKey,
  mergeSettings,
  validateSettingValue,
} from "./lib/settings";
import {
  GRANT_TTL_MS,
  SESSION_TTL_MS,
  buildClearedGrantCookie,
  buildClearedSessionCookie,
  buildGrantCookie,
  buildSessionCookie,
  getGrantTokenFromCookie,
  getSessionTokenFromCookie,
  hashPassword,
  hmacSha256Hex,
  isAllowedAdminOrigin,
  isOtpCode,
  isSecureRequest,
  newOtpCode,
  newSessionToken,
  normalizeUsername,
  sha256Hex,
  timingSafeEqualHex,
  validateNewPassword,
  verifyPassword,
  PASSWORD_POLICY_MESSAGE,
} from "./lib/admin-auth";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

type ContactPayload = {
  name: string;
  email: string;
  message: string;
  company?: string;
};

/** Minimal D1 typings so we don't need @cloudflare/workers-types. */
type D1Result<T = Record<string, unknown>> = {
  results: T[];
  success: boolean;
};
type D1Statement = {
  bind: (...values: unknown[]) => D1Statement;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<D1Result<T>>;
  run: () => Promise<{ success: boolean; meta?: { last_row_id?: number; changes?: number } }>;
};
type D1Database = {
  prepare: (query: string) => D1Statement;
  batch?: (statements: D1Statement[]) => Promise<unknown[]>;
};

type WorkerEnv = {
  DB?: D1Database;
  R2_BUCKET?: R2Bucket;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  CONTACT_TO_EMAIL?: string;
  CONTACT_RATE_LIMIT_MAX?: string;
  CONTACT_RATE_LIMIT_WINDOW_MS?: string;
  CONTACT_RETENTION_DAYS?: string;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD_HASH?: string;
  ADMIN_PASSWORD_SALT?: string;
  ADMIN_EMAIL?: string;
  ADMIN_OTP_SECRET?: string;
  TURNSTILE_SECRET_KEY?: string;
  // Opt-in only: enables the no-D1 in-memory fallback (seeds + env admin +
  // waived step-up) for local dev. Must stay unset in production so a missing
  // DB binding can never silently bypass auth/step-up.
  LOCAL_DEV_FALLBACK?: string;
};

/** Minimal R2 typings so we don't need @cloudflare/workers-types. */
type R2Bucket = {
  put: (
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options?: { httpMetadata?: Record<string, string> },
  ) => Promise<unknown>;
  get: (key: string) => Promise<{
    body: ReadableStream | null;
    httpMetadata?: { contentType?: string };
  } | null>;
};

const CONTACT_API_PATH = "/api/contact";
const CONTENT_API_PATH = "/api/content";
const SETTINGS_API_PATH = "/api/settings";
const STATUS_API_PATH = "/api/status";
const RSS_PATH = "/rss.xml";
const ADMIN_API_PREFIX = "/api/admin/";
const ROBOTS_PATH = "/robots.txt";
const SITEMAP_PATH = "/sitemap.xml";
const DEFAULT_TO_EMAIL = "divyanshakya.dev@gmail.com";
const DEFAULT_FROM_EMAIL = "onboarding@resend.dev";
const DEFAULT_RATE_LIMIT_MAX = 5;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_CONTACT_RETENTION_DAYS = 180;
const MAX_CONTACT_RETENTION_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOGIN_RATE_LIMIT_MAX = 5;
const LOGIN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
// Step-up (OTP) policy: emailed 6-digit codes, short-lived and attempt-capped;
// a verified grant then unlocks mutations for GRANT_TTL_MS.
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_SEND_PER_HOUR = 5;
const OTP_MIN_RESEND_MS = 60 * 1000;
const OTP_VERIFY_IP_MAX = 10;
const OTP_VERIFY_IP_WINDOW_MS = 10 * 60 * 1000;
const OTP_REQUIRED_ERROR = "Step-up verification required. Verify the emailed code first.";
// DoS guard: every JSON endpoint shares this cap (largest legit payload is a
// few KB — description 4000 + meta 4000 + tags). Oversized bodies are
// rejected before JSON.parse ever runs.
const MAX_JSON_BYTES = 64 * 1024;
const GENERIC_AUTH_ERROR = "Invalid username or password.";
// Fixed dummy PBKDF2 operands: burned on every unknown-user login so valid
// and invalid usernames take the same time (timing-oracle defence).
const DUMMY_SALT_HEX = "00".repeat(16);
const DUMMY_HASH_HEX = "00".repeat(32);

let serverEntryPromise: Promise<ServerEntry> | undefined;
const contactRateLimitStore = new Map<string, number[]>();
const loginRateLimitStore = new Map<string, number[]>();
const otpVerifyRateLimitStore = new Map<string, number[]>();

/* In-memory fallbacks for local dev before D1 is bound. Not for production. */
type FallbackSession = { username: string; userId: number; expiresAt: number };
const fallbackSessions = new Map<string, FallbackSession>();
type FallbackRow = Record<string, unknown>;
const fallbackContent = new Map<number, FallbackRow>();
const fallbackSettings: Record<string, string> = {};
let fallbackContentSeq = 1000;
let fallbackSeeded = false;

function seedFallbackContent() {
  if (fallbackSeeded) return;
  fallbackSeeded = true;
  const now = Date.now();
  for (const kind of CONTENT_KINDS) {
    for (const seed of SEEDS[kind]) {
      const id = fallbackContentSeq++;
      fallbackContent.set(id, {
        id,
        kind: seed.kind,
        title: seed.title,
        subtitle: seed.subtitle,
        description: seed.description,
        url: seed.url,
        image: seed.image,
        tags: JSON.stringify(seed.tags),
        meta: JSON.stringify(seed.meta ?? {}),
        sort_order: seed.sort_order,
        is_visible: 1,
        created_at: now,
        updated_at: now,
      });
    }
  }
}

const CSP_NONCE_HEADER = "x-csp-nonce";

function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "");
}

function withHeader(headers: Headers, name: string, value: string): Headers {
  const next = new Headers(headers);
  next.set(name, value);
  return next;
}

// Rebuild the SSR request with the CSP nonce header. `new Request(request, …)`
// trips undici in Node when reusing a consumed/streamed body, so construct
// fresh and only attach a body when one is present.
function buildSsrRequest(request: Request, nonce: string): Request {
  const headers = withHeader(request.headers, CSP_NONCE_HEADER, nonce);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  if (!hasBody || !request.body) {
    return new Request(request.url, { method: request.method, headers });
  }
  return new Request(request.url, {
    method: request.method,
    headers,
    body: request.body,
    // @ts-expect-error duplex is required for streaming request bodies
    duplex: "half",
  });
}

function contentSecurityPolicy(nonce?: string): string {
  // With a per-request nonce, inline scripts/styles must carry it and
  // 'unsafe-inline' is omitted (a nonce makes it redundant and browsers
  // ignore 'unsafe-inline' when a nonce is present anyway). Without a
  // nonce (JSON APIs, error pages) fall back to 'unsafe-inline'.
  const inline = nonce ? `'nonce-${nonce}'` : "'unsafe-inline'";
  return [
    "default-src 'self'",
    // SSR/hydration + the theme bootstrap emit inline scripts/styles.
    // Turnstile + the optional Web Analytics beacon are external scripts.
    `script-src 'self' ${inline} https://challenges.cloudflare.com https://static.cloudflareinsights.com`,
    `style-src 'self' ${inline}`,
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self' https://challenges.cloudflare.com https://cloudflareinsights.com",
    "frame-src https://challenges.cloudflare.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

function securityHeaders(nonce?: string): HeadersInit {
  return {
    "content-security-policy": contentSecurityPolicy(nonce),
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    // HTTPS-only for 1 year incl. subdomains; only ever sent over HTTPS by
    // browsers, so it is a no-op on local http dev.
    "strict-transport-security": "max-age=31536000; includeSubDomains",
  };
}

function withSecurityHeaders(response: Response, nonce?: string): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(securityHeaders(nonce))) headers.set(k, v);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(payload: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...securityHeaders(),
      ...(extraHeaders ?? {}),
    },
  });
}

type ReaderLookup =
  | { state: "not-reading" }
  | { state: "missing" }
  | { state: "found"; kind: "research" | "blog"; item: ContentItem };

/** Resolve a `/reading/:kind/:id` page to a published item, if any. */
async function lookupReaderItem(env: unknown, pathname: string): Promise<ReaderLookup> {
  const match = pathname.match(/^\/reading\/([^/]+)\/([^/]+)\/?$/);
  if (!match) return { state: "not-reading" };
  let kind: string;
  let id: string;
  try {
    kind = decodeURIComponent(match[1]!);
    id = decodeURIComponent(match[2]!);
  } catch {
    return { state: "missing" };
  }
  if (kind !== "research" && kind !== "blog") return { state: "missing" };
  try {
    const { items } = await queryVisibleContent(getDb(env), kind);
    const item = items.find((candidate) => String(candidate.id) === id);
    return item ? { state: "found", kind, item } : { state: "missing" };
  } catch {
    // Let the page render (and its client API fetch decide) if D1 is unavailable.
    return { state: "not-reading" };
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Fill SSR head metadata for an article before hydration. */
async function injectReaderMetadata(
  response: Response,
  kind: "research" | "blog",
  item: ContentItem,
  nonce: string,
): Promise<Response> {
  const html = await response.text();
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  if (!html.includes("</head>")) return new Response(html, { status: response.status, headers });

  const title = `${item.title} | ${site.name}`;
  const description = item.description || item.subtitle || `Research notes by ${site.name}.`;
  const canonical = `${site.url}/reading/${kind}/${encodeURIComponent(String(item.id))}`;
  const titleAttr = escapeHtml(title);
  const descriptionAttr = escapeHtml(description);
  const descriptionMeta = `<meta name="description" content="${descriptionAttr}">`;
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "Article",
    headline: item.title,
    description: item.description || item.subtitle || undefined,
    author: { "@type": "Person", name: site.name, url: site.url },
    mainEntityOfPage: canonical,
  }).replace(/</g, "\\u003c");

  let out = html.replace(/<title>[^<]*<\/title>/i, `<title>${titleAttr}</title>`);
  if (/<meta\b[^>]*\bname=["']description["'][^>]*>/i.test(out)) {
    out = out.replace(/<meta\b[^>]*\bname=["']description["'][^>]*>/i, descriptionMeta);
  } else {
    out = out.replace(
      /<\/title>/i,
      `</title><meta name="description" content="${descriptionAttr}">`,
    );
  }
  out = out.replace(
    /<meta\b[^>]*\bproperty=["']og:title["'][^>]*>/i,
    `<meta property="og:title" content="${titleAttr}">`,
  );
  out = out.replace(
    /<meta\b[^>]*\bproperty=["']og:description["'][^>]*>/i,
    `<meta property="og:description" content="${descriptionAttr}">`,
  );
  out = out.replace(
    "</head>",
    `<script type="application/ld+json" nonce="${escapeHtml(nonce)}">${jsonLd}</script></head>`,
  );
  return new Response(out, { status: response.status, headers });
}

async function sitemapResponse(env: unknown): Promise<Response> {
  const db = getDb(env);
  const readerUrls: { loc: string; lastmod?: string }[] = [];
  for (const kind of ["research", "blog"] as ContentKind[]) {
    const { items } = await queryVisibleContent(db, kind);
    for (const item of items) {
      const ts = item.updated_at ?? item.created_at;
      readerUrls.push({
        loc: `${site.url}/reading/${kind}/${encodeURIComponent(String(item.id))}`,
        lastmod: typeof ts === "number" ? new Date(ts).toISOString() : undefined,
      });
    }
  }
  const readerEntries = readerUrls
    .map(
      (entry) => `  <url>
    <loc>${escapeXml(entry.loc)}</loc>
${entry.lastmod ? `    <lastmod>${entry.lastmod}</lastmod>\n` : ""}  </url>`,
    )
    .join("\n");
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${site.url}/</loc>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
${readerEntries}
</urlset>
`;

  return new Response(body, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=0, must-revalidate",
      ...securityHeaders(),
    },
  });
}

function robotsResponse(): Response {
  const body = `User-agent: *
Allow: /
Disallow: /admin
Disallow: /api/admin/

Sitemap: ${site.url}/sitemap.xml
`;

  return new Response(body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=0, must-revalidate",
      ...securityHeaders(),
    },
  });
}

function getWorkerEnv(env: unknown): WorkerEnv {
  if (env && typeof env === "object") {
    return env as WorkerEnv;
  }
  return {};
}

function getEnvValue(workerEnv: WorkerEnv, key: keyof WorkerEnv): string | undefined {
  const fromWorker = workerEnv[key];
  if (typeof fromWorker === "string" && (fromWorker as string).trim()) {
    return (fromWorker as string).trim();
  }

  if (typeof process !== "undefined") {
    const fromProcess = (process.env as Record<string, string | undefined>)[key as string];
    if (typeof fromProcess === "string" && fromProcess.trim()) {
      return fromProcess.trim();
    }
  }

  return undefined;
}

function getDb(env: unknown): D1Database | null {
  const workerEnv = getWorkerEnv(env);
  const db = workerEnv.DB;
  if (db && typeof (db as D1Database).prepare === "function") return db;
  return null;
}

/**
 * Local-dev-only fallback switch. When unset (the production default), a
 * missing D1 binding means "not configured": auth denies and mutations fail
 * closed instead of silently using in-memory data + env credentials.
 */
function isLocalDevFallback(env: unknown): boolean {
  const workerEnv = getWorkerEnv(env);
  const value = getEnvValue(workerEnv, "LOCAL_DEV_FALLBACK")?.toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getNumberEnvValue(
  workerEnv: WorkerEnv,
  key: "CONTACT_RATE_LIMIT_MAX" | "CONTACT_RATE_LIMIT_WINDOW_MS",
  fallback: number,
): number {
  const value = getEnvValue(workerEnv, key);
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getClientIp(request: Request): string {
  // Only trust Cloudflare's injected header. X-Forwarded-For is attacker-
  // controlled off the Cloudflare edge, so honoring it would let a caller
  // rotate rate-limit/lockout keys at will.
  return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
}

/**
 * Pseudonymize the client IP before it touches storage. A keyed hash is used
 * when a secret is configured (ADMIN_OTP_SECRET / RESEND_API_KEY); otherwise
 * fall back to a salted SHA-256 so raw addresses are still never persisted.
 */
async function contactIpDigest(env: unknown, ip: string): Promise<string> {
  const workerEnv = getWorkerEnv(env);
  const secret =
    getEnvValue(workerEnv, "ADMIN_OTP_SECRET") || getEnvValue(workerEnv, "RESEND_API_KEY");
  const input = `contact-ip:${ip}`;
  return secret ? hmacSha256Hex(secret, input) : sha256Hex(input);
}

function getContactRetentionCutoff(env: unknown): number {
  const workerEnv = getWorkerEnv(env);
  const raw = getEnvValue(workerEnv, "CONTACT_RETENTION_DAYS");
  let days = DEFAULT_CONTACT_RETENTION_DAYS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      days = Math.min(parsed, MAX_CONTACT_RETENTION_DAYS);
    }
  }
  return Date.now() - days * DAY_MS;
}

function hitRateLimit(
  store: Map<string, number[]>,
  key: string,
  windowMs: number,
  max: number,
): boolean {
  const now = Date.now();
  if (store.size > 10_000) {
    const cutoff = now - windowMs;
    for (const [k, timestamps] of store) {
      const latest = timestamps[timestamps.length - 1];
      if (latest === undefined || latest < cutoff) store.delete(k);
    }
  }
  const existing = store.get(key) ?? [];
  const recent = existing.filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    store.set(key, recent);
    return true;
  }
  recent.push(now);
  store.set(key, recent);
  return false;
}

async function isContactRateLimited(
  request: Request,
  env: unknown,
  ipDigest?: string,
): Promise<boolean> {
  const workerEnv = getWorkerEnv(env);
  const windowMs = getNumberEnvValue(
    workerEnv,
    "CONTACT_RATE_LIMIT_WINDOW_MS",
    DEFAULT_RATE_LIMIT_WINDOW_MS,
  );
  const maxRequests = getNumberEnvValue(
    workerEnv,
    "CONTACT_RATE_LIMIT_MAX",
    DEFAULT_RATE_LIMIT_MAX,
  );
  const db = getDb(env);
  const bucket = `contact-ip:${ipDigest ?? (await contactIpDigest(env, getClientIp(request)))}`;
  if (!db) return hitRateLimit(contactRateLimitStore, bucket, windowMs, maxRequests);
  const now = Date.now();
  const cutoff = now - windowMs;
  try {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM contact_rate_limits WHERE bucket = ? AND created_at > ?")
      .bind(bucket, cutoff)
      .first<{ n: number }>();
    if (Number(row?.n ?? 0) >= maxRequests) return true;
    await db
      .prepare("DELETE FROM contact_rate_limits WHERE created_at <= ?")
      .bind(cutoff)
      .run()
      .catch(() => {});
    await db
      .prepare("INSERT INTO contact_rate_limits (bucket, created_at) VALUES (?, ?)")
      .bind(bucket, now)
      .run();
    return false;
  } catch (error) {
    console.error("Contact throttle check failed", error);
    return hitRateLimit(contactRateLimitStore, bucket, windowMs, maxRequests);
  }
}

function isLoginRateLimited(request: Request): boolean {
  return hitRateLimit(
    loginRateLimitStore,
    `login:${getClientIp(request)}`,
    LOGIN_RATE_LIMIT_WINDOW_MS,
    LOGIN_RATE_LIMIT_MAX,
  );
}

/**
 * Persistent login throttle. Checks failed-attempt counts for the client IP
 * and the target username within the window; returns true when either is at
 * or over the cap, otherwise records this attempt. Falls back to the
 * in-memory limiter when D1 is unavailable (local dev).
 */
async function isLoginRateLimitedPersistent(
  request: Request,
  env: unknown,
  username: string,
): Promise<boolean> {
  const db = getDb(env);
  if (!db) return isLoginRateLimited(request);
  const ip = getClientIp(request);
  const now = Date.now();
  const cutoff = now - LOGIN_RATE_LIMIT_WINDOW_MS;
  const buckets = [`login-ip:${ip}`, `login-user:${username.toLowerCase()}`];
  try {
    for (const bucket of buckets) {
      const row = await db
        .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE bucket = ? AND created_at > ?")
        .bind(bucket, cutoff)
        .first<{ n: number }>();
      if (Number(row?.n ?? 0) >= LOGIN_RATE_LIMIT_MAX) return true;
    }
    // Opportunistic prune keeps the table from growing unbounded.
    await db.prepare("DELETE FROM login_attempts WHERE created_at <= ?").bind(cutoff).run();
    const stmt = db.prepare("INSERT INTO login_attempts (bucket, created_at) VALUES (?, ?)");
    const inserts = buckets.map((bucket) => stmt.bind(bucket, now));
    if (db.batch) await db.batch(inserts);
    else for (const s of inserts) await s.run();
    return false;
  } catch (error) {
    // Keep the best-effort per-isolate limiter active if the throttle table or
    // its migration is unavailable instead of disabling brute-force protection.
    console.error("Login throttle check failed; using in-memory fallback", error);
    return isLoginRateLimited(request);
  }
}

async function clearLoginAttempts(request: Request, env: unknown, username: string): Promise<void> {
  const db = getDb(env);
  if (!db) {
    loginRateLimitStore.delete(`login:${getClientIp(request)}`);
    return;
  }
  try {
    const stmt = db.prepare("DELETE FROM login_attempts WHERE bucket = ?");
    const deletes = [
      stmt.bind(`login-ip:${getClientIp(request)}`),
      stmt.bind(`login-user:${username.toLowerCase()}`),
    ];
    if (db.batch) await db.batch(deletes);
    else for (const s of deletes) await s.run();
  } catch (error) {
    console.error("Clearing login attempts failed", error);
  }
}

const MAX_NAME_LENGTH = 120;
const MAX_EMAIL_LENGTH = 254;
const MAX_MESSAGE_LENGTH = 5000;

function parseContactPayload(payload: unknown): ContactPayload | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const data = payload as Record<string, unknown>;
  const name = typeof data.name === "string" ? data.name.trim() : "";
  const email = typeof data.email === "string" ? data.email.trim() : "";
  const message = typeof data.message === "string" ? data.message.trim() : "";

  if (
    !name ||
    !email ||
    !message ||
    name.length > MAX_NAME_LENGTH ||
    email.length > MAX_EMAIL_LENGTH ||
    message.length > MAX_MESSAGE_LENGTH ||
    !isValidEmail(email)
  ) {
    return null;
  }

  return { name, email, message };
}

type StoredMessage = {
  id: number;
  name: string;
  email: string;
  message: string;
  ip: string;
  created_at: number;
};

/* In-memory inbox for local dev before D1 is bound (capped). Not for production. */
const fallbackMessages: StoredMessage[] = [];
let fallbackMessageSeq = 1;

function pruneFallbackMessages(retentionCutoff: number): void {
  for (let i = fallbackMessages.length - 1; i >= 0; i--) {
    if (fallbackMessages[i].created_at < retentionCutoff) fallbackMessages.splice(i, 1);
  }
}

async function storeContactMessage(
  db: D1Database | null,
  entry: Omit<StoredMessage, "id" | "created_at">,
  retentionCutoff: number,
): Promise<void> {
  const created_at = Date.now();
  if (db) {
    await db
      .prepare(
        "INSERT INTO contact_messages (name, email, message, ip, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(entry.name, entry.email, entry.message, entry.ip, created_at)
      .run();
    await db
      .prepare("DELETE FROM contact_messages WHERE created_at < ?")
      .bind(retentionCutoff)
      .run()
      .catch((error) => console.error("Contact retention prune failed", error));
    return;
  }
  pruneFallbackMessages(retentionCutoff);
  fallbackMessages.push({ ...entry, id: fallbackMessageSeq++, created_at });
  if (fallbackMessages.length > 200) fallbackMessages.splice(0, fallbackMessages.length - 200);
}

async function listContactMessages(
  db: D1Database | null,
  limit: number,
  retentionCutoff: number,
): Promise<StoredMessage[]> {
  if (db) {
    await db
      .prepare("DELETE FROM contact_messages WHERE created_at < ?")
      .bind(retentionCutoff)
      .run()
      .catch((error) => console.error("Contact retention prune failed", error));
    const res = await db
      .prepare(
        "SELECT id, name, email, message, ip, created_at FROM contact_messages ORDER BY id DESC LIMIT ?",
      )
      .bind(limit)
      .all<Record<string, unknown>>();
    return res.results.map((r) => ({
      id: Number(r.id ?? 0),
      name: String(r.name ?? ""),
      email: String(r.email ?? ""),
      message: String(r.message ?? ""),
      ip: String(r.ip ?? ""),
      created_at: Number(r.created_at ?? 0),
    }));
  }
  pruneFallbackMessages(retentionCutoff);
  return [...fallbackMessages].sort((a, b) => b.id - a.id).slice(0, limit);
}

async function fetchWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs = 10_000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Cloudflare Turnstile check — enforced only when a secret is configured. */
async function verifyTurnstile(secret: string, token: string, ip: string): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret, response: token, remoteip: ip }),
      },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}

async function handleContactRequest(request: Request, env: unknown): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "POST", ...securityHeaders() },
    });
  }

  const body = await readJson(request);
  if (body === undefined) {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const payload = parseContactPayload(body);
  if (!payload) {
    return jsonResponse({ error: "Invalid contact payload" }, 400);
  }

  if ((body as Record<string, unknown>).company) {
    return jsonResponse({ ok: true });
  }

  const clientIp = getClientIp(request);
  const ipDigest = await contactIpDigest(env, clientIp);

  // Throttle before Turnstile: invalid/missing captcha tokens must not bypass
  // the per-IP limiter, and D1 persistence keeps the cap shared across isolates.
  if (await isContactRateLimited(request, env, ipDigest)) {
    return jsonResponse({ error: "Too many requests. Please try again later." }, 429);
  }

  const workerEnv = getWorkerEnv(env);

  // Captcha gate (only when the owner configured Turnstile).
  const turnstileSecret = getEnvValue(workerEnv, "TURNSTILE_SECRET_KEY");
  if (turnstileSecret) {
    const token =
      typeof (body as Record<string, unknown>)["cf-turnstile-response"] === "string"
        ? ((body as Record<string, unknown>)["cf-turnstile-response"] as string)
        : "";
    if (!token) {
      return jsonResponse({ error: "Please complete the captcha." }, 400);
    }
    const human = await verifyTurnstile(turnstileSecret, token, clientIp);
    if (!human) {
      return jsonResponse({ error: "Captcha verification failed. Try again." }, 403);
    }
  }

  // Persist first: no lead is ever lost to a mail-provider outage. Without
  // D1, only an explicit local-dev fallback may use the in-memory inbox.
  let stored = false;
  const db = getDb(env);
  if (db || isLocalDevFallback(env)) {
    try {
      await storeContactMessage(
        db,
        {
          name: payload.name,
          email: payload.email,
          message: payload.message,
          ip: ipDigest,
        },
        getContactRetentionCutoff(env),
      );
      stored = true;
    } catch (error) {
      console.error("Contact store failed", error);
    }
  }

  const resendApiKey = getEnvValue(workerEnv, "RESEND_API_KEY");
  if (!resendApiKey) {
    // Stored above — the admin inbox is the delivery channel in dev.
    if (stored) return jsonResponse({ ok: true, emailed: false });
    return jsonResponse({ error: "Could not save your message. Please try again." }, 503);
  }

  const toEmail = getEnvValue(workerEnv, "CONTACT_TO_EMAIL") || DEFAULT_TO_EMAIL;
  const fromEmail = getEnvValue(workerEnv, "RESEND_FROM_EMAIL") || DEFAULT_FROM_EMAIL;

  try {
    const resendResponse = await fetchWithTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [toEmail],
        reply_to: payload.email,
        subject: `Portfolio contact from ${payload.name}`,
        text: `Name: ${payload.name}\nEmail: ${payload.email}\n\nMessage:\n${payload.message}`,
      }),
    });

    if (!resendResponse.ok) {
      const errorText = await resendResponse.text();
      console.error("Resend API error", resendResponse.status, errorText);
      // Stored is the fallback channel; only claim success if something landed.
      if (stored) return jsonResponse({ ok: true, emailed: false });
      return jsonResponse({ error: "Could not deliver your message. Please try again." }, 502);
    }
  } catch (error) {
    console.error("Resend contact send failed", error);
    if (stored) return jsonResponse({ ok: true, emailed: false });
    return jsonResponse({ error: "Could not deliver your message. Please try again." }, 502);
  }

  return jsonResponse({ ok: true, emailed: true });
}

async function handleAdminMessages(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;

  if (request.method === "GET") {
    const url = new URL(request.url);
    const rawLimit = Number(url.searchParams.get("limit") ?? 50);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.trunc(rawLimit)) : 50;
    try {
      return jsonResponse({
        items: await listContactMessages(getDb(env), limit, getContactRetentionCutoff(env)),
      });
    } catch (error) {
      console.error("Inbox read failed", error);
      return jsonResponse({ error: "Failed to load the inbox." }, 500);
    }
  }

  return new Response("Method not allowed", {
    status: 405,
    headers: { allow: "GET", ...securityHeaders() },
  });
}

async function handleAdminMessageDelete(
  request: Request,
  env: unknown,
  idStr: string,
): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  const id = parseId(idStr);
  if (id === null) return jsonResponse({ error: "Invalid id." }, 400);
  const grant = await requireGrant(request, env, user);
  if (grant instanceof Response) return grant;

  const db = getDb(env);
  if (db) {
    try {
      const result = await db.prepare("DELETE FROM contact_messages WHERE id = ?").bind(id).run();
      if (result.meta?.changes === 0) {
        return jsonResponse({ error: "Not found." }, 404);
      }
      return jsonResponse({ ok: true });
    } catch (error) {
      console.error("Inbox delete failed", error);
      return jsonResponse({ error: "Failed to delete message." }, 500);
    }
  }
  const idx = fallbackMessages.findIndex((m) => m.id === id);
  if (idx === -1) return jsonResponse({ error: "Not found." }, 404);
  fallbackMessages.splice(idx, 1);
  return jsonResponse({ ok: true });
}

/* ---------------- Media uploads (optional R2 bucket) ---------------- */

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = MAX_UPLOAD_BYTES + 64 * 1024;
const UPLOAD_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

function getBucket(env: unknown): R2Bucket | null {
  const workerEnv = getWorkerEnv(env);
  const bucket = workerEnv.R2_BUCKET;
  if (bucket && typeof bucket.put === "function" && typeof bucket.get === "function") {
    return bucket;
  }
  return null;
}

function randomSuffix(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readBodyCapped(
  request: Request,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const body = request.body;
  if (!body) {
    const buf = await request.arrayBuffer();
    return buf.byteLength > limit ? null : new Uint8Array(buf);
  }
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function handleAdminUpload(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  const grant = await requireGrant(request, env, user);
  if (grant instanceof Response) return grant;

  const bucket = getBucket(env);
  if (!bucket) {
    return jsonResponse(
      { error: "Media bucket not bound. See docs/MEDIA_UPLOADS.md to set up R2." },
      501,
    );
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BODY_BYTES) {
    return jsonResponse({ error: "File must be non-empty and ≤ 2 MB." }, 413);
  }

  const capped = await readBodyCapped(request, MAX_UPLOAD_BODY_BYTES);
  if (capped === null) {
    return jsonResponse({ error: "File must be non-empty and ≤ 2 MB." }, 413);
  }

  let form: FormData;
  try {
    form = await new Request(request.url, {
      method: "POST",
      headers: { "content-type": request.headers.get("content-type") ?? "" },
      body: capped,
    }).formData();
  } catch {
    return jsonResponse({ error: "Invalid multipart body." }, 400);
  }
  // Duck-typed file check: `instanceof File` breaks across realms
  // (jsdom tests, workers), so validate shape instead.
  const part = form.get("file");
  const file =
    part && typeof part === "object" && typeof (part as File).arrayBuffer === "function"
      ? (part as File)
      : null;
  if (!file) {
    return jsonResponse({ error: "No file attached (field name: file)." }, 400);
  }
  const fileType = typeof file.type === "string" ? file.type : "";
  const fileSize = typeof file.size === "number" ? file.size : 0;
  const ext = UPLOAD_EXT[fileType];
  if (!ext) {
    return jsonResponse({ error: "Only PNG, JPEG, WebP, GIF or AVIF images." }, 400);
  }
  if (fileSize <= 0 || fileSize > MAX_UPLOAD_BYTES) {
    return jsonResponse({ error: "File must be non-empty and ≤ 2 MB." }, 400);
  }

  const key = `uploads/${user.id}/${Date.now()}-${randomSuffix()}.${ext}`;
  try {
    await bucket.put(key, await file.arrayBuffer(), {
      httpMetadata: {
        contentType: fileType,
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
  } catch (error) {
    console.error("R2 upload failed", error);
    return jsonResponse({ error: "Upload failed." }, 500);
  }
  return jsonResponse({ ok: true, url: `/media/${key}` }, 201);
}

async function handleMediaRequest(request: Request, env: unknown, key: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "GET, HEAD", ...securityHeaders() },
    });
  }
  // Locked to the uploads prefix: no traversal, no absolute paths.
  if (!/^uploads\/[A-Za-z0-9][A-Za-z0-9/_.-]{0,200}$/.test(key) || key.includes("..")) {
    return jsonResponse({ error: "Not found." }, 404);
  }
  const bucket = getBucket(env);
  if (!bucket) return jsonResponse({ error: "Not found." }, 404);
  let obj: { body: ReadableStream | null; httpMetadata?: { contentType?: string } } | null;
  try {
    obj = await bucket.get(key);
  } catch (error) {
    console.error("R2 read failed", error);
    return jsonResponse({ error: "Not found." }, 404);
  }
  if (!obj || !obj.body) return jsonResponse({ error: "Not found." }, 404);
  // Buffer through the reader instead of streaming the foreign object
  // straight into Response: R2/test doubles may hand us a cross-realm
  // ReadableStream that Response brand-checks reject. Uploads are ≤2 MB,
  // so one buffered copy is always cheap (and identical on Workers).
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const reader = (obj.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value as Uint8Array<ArrayBuffer>);
    }
    const total = chunks.reduce((n, c) => n + c.length, 0);
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.length;
    }
  } catch (error) {
    console.error("R2 read failed", error);
    return jsonResponse({ error: "Not found." }, 404);
  }
  return new Response(bytes, {
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable",
      ...securityHeaders(),
    },
  });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function rssResponse(env: unknown): Promise<Response> {
  const db = getDb(env);
  const kinds: ContentKind[] = ["research", "blog"];
  const entries: { title: string; link: string; description: string; date?: string }[] = [];
  for (const kind of kinds) {
    const { items } = await queryVisibleContent(db, kind);
    for (const item of items) {
      const ts = item.updated_at ?? item.created_at;
      entries.push({
        title: item.title,
        link: `${site.url}/reading/${kind}/${encodeURIComponent(String(item.id))}`,
        description: item.description || item.subtitle,
        date: typeof ts === "number" ? new Date(ts).toUTCString() : undefined,
      });
    }
  }
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeXml(site.title)}</title>
    <link>${site.url}/</link>
    <description>${escapeXml(site.description)}</description>
    <language>en-in</language>
${entries
  .slice(0, 40)
  .map(
    (e) => `    <item>
      <title>${escapeXml(e.title)}</title>
      <link>${escapeXml(e.link)}</link>
      <description>${escapeXml(e.description)}</description>
${e.date ? `      <pubDate>${e.date}</pubDate>\n` : ""}    </item>`,
  )
  .join("\n")}
  </channel>
</rss>
`;
  return new Response(body, {
    headers: {
      "content-type": "application/rss+xml; charset=utf-8",
      "cache-control": "public, max-age=0, must-revalidate",
      ...securityHeaders(),
    },
  });
}

async function handleStatusRequest(): Promise<Response> {
  // Public liveness probe only — deployment shape and record counts are
  // available to signed-in admins via /api/admin/status.
  return jsonResponse({ ok: true, time: Date.now() }, 200, noStoreHeaders());
}

/* ---------------- Content + Admin APIs ---------------- */

/** Stream-capped body read: never buffer more than maxBytes into memory. */
async function readBodyTextCapped(request: Request, maxBytes: number): Promise<string | null> {
  try {
    if (!request.body) {
      const text = await request.text();
      return text.length <= maxBytes ? text : null;
    }
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      buf.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(buf);
  } catch {
    return null;
  }
}

async function readJson(request: Request): Promise<unknown> {
  try {
    const text = await readBodyTextCapped(request, MAX_JSON_BYTES);
    if (text === null) return undefined;
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function publicCacheHeaders(): HeadersInit {
  return { "cache-control": "public, max-age=60, s-maxage=300" };
}

function noStoreHeaders(): HeadersInit {
  return { "cache-control": "no-store" };
}

/**
 * Force `Cache-Control: no-store` on a response without disturbing its body,
 * status or other headers (notably multiple `Set-Cookie` lines). Used to keep
 * every authenticated admin API reply out of browser/proxy/CDN caches.
 */
function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const CONTENT_COLUMNS =
  "id, kind, title, subtitle, description, url, image, tags, meta, sort_order, is_visible, created_at, updated_at";

export type ContentSource = "db" | "seed" | "empty";

async function queryVisibleContent(
  db: D1Database | null,
  kind: ContentKind,
): Promise<{ items: ContentItem[]; source: ContentSource }> {
  // Single-statement snapshot so visible rows and totals can't straddle
  // D1 replication states and briefly report an empty section.
  const snapshot = (rows: ContentItem[]): { items: ContentItem[]; source: ContentSource } => {
    // isLiveRow folds in scheduled publishing (meta.publish_at in future)
    // alongside the visibility flag — one place for every source.
    const visible = sortContent(rows.filter((r) => isLiveRow(r)));
    if (visible.length > 0) return { items: visible, source: "db" };
    if (rows.length > 0) return { items: [], source: "db" }; // admin hid everything: respect it
    const seeds = SEEDS[kind].filter((s) => isLiveRow(s));
    return seeds.length > 0 ? { items: seeds, source: "seed" } : { items: [], source: "empty" };
  };

  if (db) {
    try {
      const res = await db
        .prepare(
          `SELECT ${CONTENT_COLUMNS} FROM content_items WHERE kind = ? ORDER BY sort_order ASC, id ASC`,
        )
        .bind(kind)
        .all<Record<string, unknown>>();
      return snapshot(res.results.map(rowToContentItem));
    } catch (error) {
      console.error("D1 content query failed, falling back to seed", error);
    }
  }
  seedFallbackContent();
  return snapshot(
    [...fallbackContent.values()].filter((r) => r.kind === kind).map(rowToContentItem),
  );
}

async function queryAllContent(
  db: D1Database | null,
  kind: ContentKind | "all",
): Promise<ContentItem[]> {
  if (db) {
    const res =
      kind === "all"
        ? await db
            .prepare(
              `SELECT ${CONTENT_COLUMNS} FROM content_items ORDER BY kind ASC, sort_order ASC, id ASC`,
            )
            .all<Record<string, unknown>>()
        : await db
            .prepare(
              `SELECT ${CONTENT_COLUMNS} FROM content_items WHERE kind = ? ORDER BY sort_order ASC, id ASC`,
            )
            .bind(kind)
            .all<Record<string, unknown>>();
    return res.results.map(rowToContentItem);
  }
  seedFallbackContent();
  const rows = [...fallbackContent.values()].map(rowToContentItem);
  const filtered = kind === "all" ? rows : rows.filter((i) => i.kind === kind);
  return filtered.sort((a, b) =>
    kind === "all"
      ? a.kind.localeCompare(b.kind) || a.sort_order - b.sort_order
      : a.sort_order - b.sort_order,
  );
}

async function handleContentRequest(request: Request, env: unknown): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "GET", ...securityHeaders() },
    });
  }
  const url = new URL(request.url);
  const kindParam = url.searchParams.get("kind");
  if (!kindParam || !isContentKind(kindParam)) {
    return jsonResponse({ error: "Invalid kind. Use one of: " + CONTENT_KINDS.join(", ") }, 400);
  }
  const { items, source } = await queryVisibleContent(getDb(env), kindParam);
  // Never cache an empty answer: it must not poison edge/browser caches.
  // Non-empty answers carry the source so deliberate admin-hides stay distinct.
  return jsonResponse(
    { items, source },
    200,
    items.length > 0 ? publicCacheHeaders() : noStoreHeaders(),
  );
}

type AdminUser = { id: number; username: string };

function pruneFallbackSessions() {
  const now = Date.now();
  for (const [tokenHash, s] of fallbackSessions) {
    if (s.expiresAt < now) fallbackSessions.delete(tokenHash);
  }
}

async function getSessionUser(request: Request, env: unknown): Promise<AdminUser | null> {
  const token = getSessionTokenFromCookie(request);
  if (!token) return null;
  const db = getDb(env);
  const now = Date.now();

  if (db) {
    try {
      const tokenHash = await sha256Hex(token);
      const row = await db
        .prepare("SELECT token_hash, user_id, expires_at FROM admin_sessions WHERE token_hash = ?")
        .bind(tokenHash)
        .first<{ token_hash: string; user_id: number; expires_at: number }>();
      if (!row || row.expires_at < now) {
        if (row) {
          await db
            .prepare("DELETE FROM admin_sessions WHERE token_hash = ?")
            .bind(tokenHash)
            .run()
            .catch(() => {});
        }
        return null;
      }
      const user = await db
        .prepare("SELECT id, username FROM admin_users WHERE id = ?")
        .bind(row.user_id)
        .first<{ id: number; username: string }>();
      if (!user) return null;
      return { id: user.id, username: user.username };
    } catch (error) {
      console.error("Session lookup failed", error);
      return null;
    }
  }

  pruneFallbackSessions();
  const tokenHash = await sha256Hex(token).catch(() => null);
  if (!tokenHash) return null;
  const session = fallbackSessions.get(tokenHash);
  if (!session || session.expiresAt < now) {
    if (session) fallbackSessions.delete(tokenHash);
    return null;
  }
  return { id: session.userId, username: session.username };
}

async function createSession(env: unknown, user: AdminUser): Promise<string> {
  const token = newSessionToken();
  const tokenHash = await sha256Hex(token);
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const db = getDb(env);
  if (db) {
    await db
      .prepare(
        "INSERT INTO admin_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      )
      .bind(tokenHash, user.id, expiresAt, Date.now())
      .run();
    db.prepare("DELETE FROM admin_sessions WHERE expires_at < ?")
      .bind(Date.now())
      .run()
      .catch(() => {});
  } else {
    pruneFallbackSessions();
    fallbackSessions.set(tokenHash, { username: user.username, userId: user.id, expiresAt });
  }
  return token;
}

async function destroySession(request: Request, env: unknown): Promise<void> {
  const token = getSessionTokenFromCookie(request);
  if (!token) return;
  const db = getDb(env);
  const tokenHash = await sha256Hex(token).catch(() => null);
  if (!tokenHash) return;
  if (db) {
    await db
      .prepare("DELETE FROM admin_sessions WHERE token_hash = ?")
      .bind(tokenHash)
      .run()
      .catch(() => {});
  } else {
    fallbackSessions.delete(tokenHash);
  }
}

/* ---------- Step-up verification (emailed one-time codes) ---------- */

type OtpRow = {
  id: number;
  user_id: number;
  code_hash: string;
  expires_at: number;
  attempts: number;
  used: number;
  created_at: number;
};

function getAlertEmail(env: unknown): string {
  const workerEnv = getWorkerEnv(env);
  return (
    getEnvValue(workerEnv, "ADMIN_EMAIL") ||
    getEnvValue(workerEnv, "CONTACT_TO_EMAIL") ||
    DEFAULT_TO_EMAIL
  );
}

async function sendOtpEmail(env: unknown, to: string, code: string): Promise<boolean> {
  const workerEnv = getWorkerEnv(env);
  const resendApiKey = getEnvValue(workerEnv, "RESEND_API_KEY");
  if (!resendApiKey) return false;
  const fromEmail = getEnvValue(workerEnv, "RESEND_FROM_EMAIL") || DEFAULT_FROM_EMAIL;
  try {
    const res = await fetchWithTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [to],
        subject: "Your portfolio admin verification code",
        text: `Your verification code is: ${code}\n\nIt expires in 10 minutes. If you did not request this, someone may have your admin password — sign in and change it immediately, then revoke sessions by changing the password.`,
      }),
    });
    if (!res.ok) {
      console.error("Resend OTP error", res.status, await res.text().catch(() => ""));
      return false;
    }
    return true;
  } catch (error) {
    console.error("Resend OTP send failed", error);
    return false;
  }
}

async function getLiveOtp(db: D1Database, userId: number): Promise<OtpRow | null> {
  const now = Date.now();
  const row = await db
    .prepare(
      "SELECT id, user_id, code_hash, expires_at, attempts, used, created_at FROM admin_otps WHERE user_id = ? AND used = 0 AND expires_at > ? ORDER BY id DESC LIMIT 1",
    )
    .bind(userId, now)
    .first<OtpRow>();
  return row;
}

async function hashOtpCode(env: unknown, userId: number, code: string): Promise<string | null> {
  const workerEnv = getWorkerEnv(env);
  const secret =
    getEnvValue(workerEnv, "ADMIN_OTP_SECRET") || getEnvValue(workerEnv, "RESEND_API_KEY");
  if (!secret) return null;
  return hmacSha256Hex(secret, `otp:${userId}:${code}`);
}

async function destroyGrant(request: Request, env: unknown): Promise<void> {
  const token = getGrantTokenFromCookie(request);
  if (!token) return;
  const tokenHash = await sha256Hex(token).catch(() => null);
  if (!tokenHash) return;
  const db = getDb(env);
  if (!db) return; // fallback mode keeps no grants
  await db
    .prepare("DELETE FROM admin_grants WHERE token_hash = ?")
    .bind(tokenHash)
    .run()
    .catch(() => {});
}

async function getGrantUser(request: Request, env: unknown): Promise<AdminUser | null> {
  const db = getDb(env);
  if (!db) return null; // caller decides fallback behavior
  const token = getGrantTokenFromCookie(request);
  if (!token) return null;
  try {
    const tokenHash = await sha256Hex(token);
    const row = await db
      .prepare("SELECT token_hash, user_id, expires_at FROM admin_grants WHERE token_hash = ?")
      .bind(tokenHash)
      .first<{ token_hash: string; user_id: number; expires_at: number }>();
    if (!row || row.expires_at < Date.now()) {
      if (row) {
        await db
          .prepare("DELETE FROM admin_grants WHERE token_hash = ?")
          .bind(tokenHash)
          .run()
          .catch(() => {});
      }
      return null;
    }
    const user = await db
      .prepare("SELECT id, username FROM admin_users WHERE id = ?")
      .bind(row.user_id)
      .first<{ id: number; username: string }>();
    if (!user) return null;
    return { id: user.id, username: user.username };
  } catch (error) {
    console.error("Grant lookup failed", error);
    return null;
  }
}

/** Step-up gate: live grant bound to the session user. Waived only in explicit local-dev fallback mode. */
async function requireGrant(
  request: Request,
  env: unknown,
  user: AdminUser,
): Promise<AdminUser | Response> {
  if (getDb(env) === null) {
    // Local dev (opt-in) has no email/DB channel, so step-up can't run.
    if (isLocalDevFallback(env)) return user;
    // Production default: a missing DB binding must never bypass step-up.
    return jsonResponse(
      { error: "Step-up verification is unavailable — database not configured." },
      503,
    );
  }
  const grant = await getGrantUser(request, env);
  if (!grant || grant.id !== user.id) {
    return jsonResponse({ error: OTP_REQUIRED_ERROR, code: "OTP_REQUIRED" }, 403);
  }
  return grant;
}

async function findAdminByUsername(
  env: unknown,
  username: string,
): Promise<{ id: number; username: string; password_hash: string; salt: string } | null> {
  const db = getDb(env);
  if (db) {
    try {
      const row = await db
        .prepare("SELECT id, username, password_hash, salt FROM admin_users WHERE username = ?")
        .bind(username)
        .first<{ id: number; username: string; password_hash: string; salt: string }>();
      return row;
    } catch (error) {
      console.error("Admin lookup failed", error);
      return null;
    }
  }
  const workerEnv = getWorkerEnv(env);
  const envUser = getEnvValue(workerEnv, "ADMIN_USERNAME")?.toLowerCase();
  const envHash = getEnvValue(workerEnv, "ADMIN_PASSWORD_HASH");
  const envSalt = getEnvValue(workerEnv, "ADMIN_PASSWORD_SALT");
  if (isLocalDevFallback(env) && envUser && envHash && envSalt && username === envUser) {
    return { id: 1, username: envUser, password_hash: envHash, salt: envSalt };
  }
  return null;
}

async function hasAnyAdmin(env: unknown): Promise<boolean> {
  const db = getDb(env);
  if (db) {
    try {
      const row = await db
        .prepare("SELECT COUNT(*) as count FROM admin_users")
        .first<{ count: number }>();
      return (row?.count ?? 0) > 0;
    } catch {
      return false;
    }
  }
  const workerEnv = getWorkerEnv(env);
  return Boolean(
    isLocalDevFallback(env) &&
    getEnvValue(workerEnv, "ADMIN_USERNAME") &&
    getEnvValue(workerEnv, "ADMIN_PASSWORD_HASH") &&
    getEnvValue(workerEnv, "ADMIN_PASSWORD_SALT"),
  );
}

async function handleAdminLogin(request: Request, env: unknown): Promise<Response> {
  const secure = isSecureRequest(request);
  if (!isAllowedAdminOrigin(request)) {
    return jsonResponse({ error: "Forbidden origin." }, 403);
  }
  const body = await readJson(request);
  const data = (body ?? {}) as Record<string, unknown>;
  const username = normalizeUsername(data.username);
  const password = typeof data.password === "string" ? data.password : "";

  // Persistent throttle (D1-backed in production) keyed by IP and username.
  if (await isLoginRateLimitedPersistent(request, env, username || "anon")) {
    return jsonResponse({ error: "Too many attempts. Try again in 10 minutes." }, 429);
  }

  if (!username || !password || password.length > 256) {
    // Generic message + dummy work (avoids user enumeration).
    await sha256Hex("dummy").catch(() => {});
    return jsonResponse({ error: GENERIC_AUTH_ERROR }, 401);
  }

  const admin = await findAdminByUsername(env, username);
  if (!admin) {
    // Equalize timing: a full dummy PBKDF2 run so unknown usernames take
    // as long as real password checks (blocks timing-based enumeration).
    await verifyPassword(password, DUMMY_SALT_HEX, DUMMY_HASH_HEX).catch(() => false);
    return jsonResponse({ error: GENERIC_AUTH_ERROR }, 401);
  }
  const valid = await verifyPassword(password, admin.salt, admin.password_hash);
  if (!valid) {
    return jsonResponse({ error: GENERIC_AUTH_ERROR }, 401);
  }

  await clearLoginAttempts(request, env, username);
  const token = await createSession(env, { id: admin.id, username: admin.username });
  return jsonResponse({ ok: true, user: { username: admin.username } }, 200, {
    "set-cookie": buildSessionCookie(token, secure),
  });
}

async function requireAdmin(request: Request, env: unknown): Promise<AdminUser | Response> {
  if (!isAllowedAdminOrigin(request)) {
    return jsonResponse({ error: "Forbidden origin." }, 403);
  }
  const user = await getSessionUser(request, env);
  if (!user) return jsonResponse({ error: "Unauthorized." }, 401);
  return user;
}

async function handleOtpRequest(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  const db = getDb(env);
  if (!db) {
    return jsonResponse(
      {
        error:
          "Step-up codes need D1 + email. Local dev fallback (LOCAL_DEV_FALLBACK=1) skips this step.",
      },
      501,
    );
  }
  const now = Date.now();
  try {
    const recent = await db
      .prepare(
        "SELECT id, created_at FROM admin_otps WHERE user_id = ? AND created_at > ? ORDER BY id DESC",
      )
      .bind(user.id, now - 60 * 60 * 1000)
      .all<{ id: number; created_at: number }>();
    if (recent.results.length >= OTP_MAX_SEND_PER_HOUR) {
      return jsonResponse({ error: "Too many codes requested. Try again in an hour." }, 429);
    }
    const latest = recent.results[0];
    if (latest && now - latest.created_at < OTP_MIN_RESEND_MS) {
      return jsonResponse({ error: "A code was just sent. Wait a minute." }, 429);
    }

    const workerEnv = getWorkerEnv(env);
    if (!getEnvValue(workerEnv, "RESEND_API_KEY")) {
      return jsonResponse(
        { error: "Email is not configured. Set RESEND_API_KEY / ADMIN_EMAIL." },
        501,
      );
    }
    const alertEmail = getAlertEmail(env);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alertEmail)) {
      return jsonResponse({ error: "Alert email is misconfigured. Set a valid ADMIN_EMAIL." }, 501);
    }

    const code = newOtpCode();
    const codeHash = await hashOtpCode(env, user.id, code);
    if (!codeHash) {
      return jsonResponse({ error: "OTP hashing secret is not configured." }, 501);
    }
    const sent = await sendOtpEmail(env, alertEmail, code);
    if (!sent) {
      // Failed sends must not consume the hourly quota or resend cooldown,
      // and should leave any previous live code untouched.
      return jsonResponse({ error: "Failed to send the code. Try again shortly." }, 502);
    }

    // Only after delivery succeeds: invalidate previous live codes, keep rows
    // inside the hourly window so the send cap can count them, and prune old.
    await db
      .prepare("UPDATE admin_otps SET used = 1 WHERE user_id = ? AND used = 0")
      .bind(user.id)
      .run();
    await db
      .prepare("DELETE FROM admin_otps WHERE user_id = ? AND created_at <= ?")
      .bind(user.id, now - 60 * 60 * 1000)
      .run()
      .catch(() => {});
    await db
      .prepare(
        "INSERT INTO admin_otps (user_id, code_hash, expires_at, attempts, used, created_at) VALUES (?, ?, ?, 0, 0, ?)",
      )
      .bind(user.id, codeHash, now + OTP_TTL_MS, now)
      .run();
    return jsonResponse({ ok: true, expiresIn: Math.floor(OTP_TTL_MS / 1000) });
  } catch (error) {
    console.error("OTP request failed", error);
    return jsonResponse({ error: "Failed to issue a code." }, 500);
  }
}

async function handleOtpVerify(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  const db = getDb(env);
  if (!db) {
    return jsonResponse(
      {
        error: "Step-up codes need D1. Local dev fallback (LOCAL_DEV_FALLBACK=1) skips this step.",
      },
      501,
    );
  }
  if (
    hitRateLimit(
      otpVerifyRateLimitStore,
      `otp:${getClientIp(request)}`,
      OTP_VERIFY_IP_WINDOW_MS,
      OTP_VERIFY_IP_MAX,
    )
  ) {
    return jsonResponse({ error: "Too many attempts. Try again in 10 minutes." }, 429);
  }
  const body = ((await readJson(request)) ?? {}) as Record<string, unknown>;
  const code = body.code;
  const now = Date.now();
  const fail = () => jsonResponse({ error: "Invalid or expired code." }, 401);
  try {
    if (!isOtpCode(code)) {
      await sha256Hex("dummy-code").catch(() => {});
      return fail();
    }
    const row = await getLiveOtp(db, user.id);
    if (!row) return fail();
    if (row.attempts >= OTP_MAX_ATTEMPTS) {
      await db.prepare("UPDATE admin_otps SET used = 1 WHERE id = ?").bind(row.id).run();
      return jsonResponse(
        { error: "Code locked after too many attempts. Request a new one." },
        403,
      );
    }
    const candidateHash = await hashOtpCode(env, user.id, code);
    if (!candidateHash) {
      return jsonResponse({ error: "Verification is not configured." }, 503);
    }
    if (!timingSafeEqualHex(candidateHash, row.code_hash)) {
      await db
        .prepare("UPDATE admin_otps SET attempts = attempts + 1 WHERE id = ?")
        .bind(row.id)
        .run();
      return fail();
    }
    await db.prepare("UPDATE admin_otps SET used = 1 WHERE id = ?").bind(row.id).run();

    const token = newSessionToken();
    const tokenHash = await sha256Hex(token);
    const expiresAt = now + GRANT_TTL_MS;
    await db
      .prepare(
        "INSERT INTO admin_grants (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      )
      .bind(tokenHash, user.id, expiresAt, now)
      .run();
    return jsonResponse({ ok: true, expiresAt }, 200, {
      "set-cookie": buildGrantCookie(token, isSecureRequest(request)),
    });
  } catch (error) {
    console.error("OTP verify failed", error);
    return jsonResponse({ error: "Verification failed." }, 500);
  }
}

async function handleOtpStatus(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  if (getDb(env) === null) {
    return jsonResponse({ verified: false, expiresAt: null, stepUp: false });
  }
  const grant = await getGrantUser(request, env);
  if (!grant || grant.id !== user.id) {
    return jsonResponse({ verified: false, expiresAt: null, stepUp: true });
  }
  const db = getDb(env)!;
  const token = getGrantTokenFromCookie(request);
  const tokenHash = token ? await sha256Hex(token).catch(() => "") : "";
  const row = await db
    .prepare("SELECT expires_at FROM admin_grants WHERE token_hash = ?")
    .bind(tokenHash)
    .first<{ expires_at: number }>()
    .catch(() => null);
  return jsonResponse({ verified: true, expiresAt: row?.expires_at ?? null, stepUp: true });
}

async function handleOtpRevoke(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  await destroyGrant(request, env);
  return jsonResponse({ ok: true }, 200, {
    "set-cookie": buildClearedGrantCookie(isSecureRequest(request)),
  });
}

function parseId(id: string): number | null {
  // Content ids are positive integers; anything else is rejected so
  // read-only seed placeholders (e.g. "seed-…") can never be edited.
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

async function handleAdminItems(request: Request, env: unknown, url: URL): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  const db = getDb(env);

  if (request.method === "GET") {
    const kindParam = url.searchParams.get("kind") ?? "all";
    if (kindParam !== "all" && !isContentKind(kindParam)) {
      return jsonResponse({ error: "Invalid kind." }, 400);
    }
    let items: ContentItem[];
    try {
      items = await queryAllContent(db, kindParam as ContentKind | "all");
    } catch (error) {
      console.error("Admin content query failed", error);
      return jsonResponse({ error: "Failed to load content." }, 500);
    }
    return jsonResponse({ items });
  }

  if (request.method === "POST") {
    const grant = await requireGrant(request, env, user);
    if (grant instanceof Response) return grant;
    const body = await readJson(request);
    const validated = validateContentInput(body);
    if (!validated.ok) return jsonResponse({ error: validated.error }, 400);
    const v = validated.value;
    const now = Date.now();
    if (db) {
      try {
        const result = await db
          .prepare(
            "INSERT INTO content_items (kind, title, subtitle, description, url, image, tags, meta, sort_order, is_visible, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            v.kind,
            v.title,
            v.subtitle ?? "",
            v.description ?? "",
            v.url ?? "",
            v.image ?? "",
            JSON.stringify(v.tags ?? []),
            JSON.stringify(v.meta ?? {}),
            v.sort_order ?? 0,
            v.is_visible === false ? 0 : 1,
            now,
            now,
          )
          .run();
        return jsonResponse({ ok: true, id: result.meta?.last_row_id ?? null }, 201);
      } catch (error) {
        console.error("Insert content failed", error);
        return jsonResponse({ error: "Failed to create item." }, 500);
      }
    }
    seedFallbackContent();
    const id = fallbackContentSeq++;
    fallbackContent.set(id, {
      id,
      kind: v.kind,
      title: v.title,
      subtitle: v.subtitle ?? "",
      description: v.description ?? "",
      url: v.url ?? "",
      image: v.image ?? "",
      tags: JSON.stringify(v.tags ?? []),
      meta: JSON.stringify(v.meta ?? {}),
      sort_order: v.sort_order ?? 0,
      is_visible: v.is_visible === false ? 0 : 1,
      created_at: now,
      updated_at: now,
    });
    return jsonResponse({ ok: true, id }, 201);
  }

  return new Response("Method not allowed", {
    status: 405,
    headers: { allow: "GET, POST", ...securityHeaders() },
  });
}

async function handleAdminItemById(
  request: Request,
  env: unknown,
  idStr: string,
): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  const db = getDb(env);
  const id = parseId(idStr);
  if (id === null) {
    return jsonResponse(
      { error: "Seed items are read-only. Add a new item to override them." },
      400,
    );
  }
  const grant = await requireGrant(request, env, user);
  if (grant instanceof Response) return grant;

  if (request.method === "PUT") {
    const body = await readJson(request);
    const validated = validateContentInput(body);
    if (!validated.ok) return jsonResponse({ error: validated.error }, 400);
    const v = validated.value;
    const now = Date.now();
    if (db) {
      try {
        const result = await db
          .prepare(
            "UPDATE content_items SET kind = ?, title = ?, subtitle = ?, description = ?, url = ?, image = ?, tags = ?, meta = ?, sort_order = ?, is_visible = ?, updated_at = ? WHERE id = ?",
          )
          .bind(
            v.kind,
            v.title,
            v.subtitle ?? "",
            v.description ?? "",
            v.url ?? "",
            v.image ?? "",
            JSON.stringify(v.tags ?? []),
            JSON.stringify(v.meta ?? {}),
            v.sort_order ?? 0,
            v.is_visible === false ? 0 : 1,
            now,
            id,
          )
          .run();
        if (result.meta?.changes === 0) {
          return jsonResponse({ error: "Not found." }, 404);
        }
        return jsonResponse({ ok: true });
      } catch (error) {
        console.error("Update content failed", error);
        return jsonResponse({ error: "Failed to update item." }, 500);
      }
    }
    const existing = fallbackContent.get(id);
    if (!existing) return jsonResponse({ error: "Not found." }, 404);
    fallbackContent.set(id, {
      ...existing,
      kind: v.kind,
      title: v.title,
      subtitle: v.subtitle ?? "",
      description: v.description ?? "",
      url: v.url ?? "",
      image: v.image ?? "",
      tags: JSON.stringify(v.tags ?? []),
      meta: JSON.stringify(v.meta ?? {}),
      sort_order: v.sort_order ?? 0,
      is_visible: v.is_visible === false ? 0 : 1,
      updated_at: now,
    });
    return jsonResponse({ ok: true });
  }

  if (request.method === "DELETE") {
    if (db) {
      try {
        const result = await db.prepare("DELETE FROM content_items WHERE id = ?").bind(id).run();
        if (result.meta?.changes === 0) {
          return jsonResponse({ error: "Not found." }, 404);
        }
        return jsonResponse({ ok: true });
      } catch (error) {
        console.error("Delete content failed", error);
        return jsonResponse({ error: "Failed to delete item." }, 500);
      }
    }
    if (!fallbackContent.delete(id)) return jsonResponse({ error: "Not found." }, 404);
    return jsonResponse({ ok: true });
  }

  return new Response("Method not allowed", {
    status: 405,
    headers: { allow: "PUT, DELETE", ...securityHeaders() },
  });
}

async function handleAdminReorder(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  const grant = await requireGrant(request, env, user);
  if (grant instanceof Response) return grant;
  const body = (await readJson(request)) as Record<string, unknown> | undefined;
  const kind = body?.kind;
  const ids = body?.ids;
  if (!isContentKind(kind) || !Array.isArray(ids) || ids.length === 0 || ids.length > 200) {
    return jsonResponse({ error: "Provide { kind, ids: number[] }." }, 400);
  }
  const numericIds: number[] = [];
  for (const raw of ids) {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(n) || n <= 0)
      return jsonResponse({ error: "Invalid id in order list." }, 400);
    numericIds.push(n);
  }
  if (new Set(numericIds).size !== numericIds.length) {
    return jsonResponse({ error: "Order list contains duplicate ids." }, 400);
  }
  const orderMismatch = (existingIds: number[]) =>
    existingIds.length !== numericIds.length || numericIds.some((id) => !existingIds.includes(id));
  const now = Date.now();
  const db = getDb(env);
  if (db) {
    try {
      const existing = await db
        .prepare("SELECT id FROM content_items WHERE kind = ?")
        .bind(kind)
        .all<{ id: number }>();
      if (orderMismatch(existing.results.map((r) => Number(r.id)))) {
        return jsonResponse(
          { error: "Order must include every item of this kind exactly once." },
          400,
        );
      }
      if (db.batch) {
        await db.batch(
          numericIds.map((id, index) =>
            db
              .prepare(
                "UPDATE content_items SET sort_order = ?, updated_at = ? WHERE id = ? AND kind = ?",
              )
              .bind(index + 1, now, id, kind),
          ),
        );
      } else {
        for (let index = 0; index < numericIds.length; index++) {
          await db
            .prepare(
              "UPDATE content_items SET sort_order = ?, updated_at = ? WHERE id = ? AND kind = ?",
            )
            .bind(index + 1, now, numericIds[index], kind)
            .run();
        }
      }
      return jsonResponse({ ok: true });
    } catch (error) {
      console.error("Reorder failed", error);
      return jsonResponse({ error: "Failed to reorder." }, 500);
    }
  }
  const fallbackIds = [...fallbackContent.values()]
    .filter((row) => row.kind === kind)
    .map((row) => Number(row.id));
  if (orderMismatch(fallbackIds)) {
    return jsonResponse({ error: "Order must include every item of this kind exactly once." }, 400);
  }
  numericIds.forEach((id, index) => {
    const row = fallbackContent.get(id);
    if (row && row.kind === kind) {
      fallbackContent.set(id, { ...row, sort_order: index + 1, updated_at: now });
    }
  });
  return jsonResponse({ ok: true });
}

async function handleAdminSeedImport(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  const grant = await requireGrant(request, env, user);
  if (grant instanceof Response) return grant;
  const db = getDb(env);
  if (!db) {
    return jsonResponse({ error: "Seed import needs D1. Nothing was changed." }, 501);
  }
  const parsed = await readJson(request);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonResponse({ error: "Provide a JSON body with { kind }." }, 400);
  }
  const kind = (parsed as Record<string, unknown>).kind;
  if (!isContentKind(kind)) {
    return jsonResponse({ error: "Invalid kind." }, 400);
  }
  const seeds = SEEDS[kind];
  if (seeds.length === 0) {
    return jsonResponse({ error: `No seeds exist for ${kind}. Add items manually instead.` }, 400);
  }
  try {
    const count = await db
      .prepare("SELECT COUNT(*) as count FROM content_items WHERE kind = ?")
      .bind(kind)
      .first<{ count: number }>();
    if ((count?.count ?? 0) > 0) {
      return jsonResponse(
        { error: "Items already exist in D1. Import runs only once on an empty table." },
        409,
      );
    }
    const now = Date.now();
    const stmt = db.prepare(
      "INSERT INTO content_items (kind, title, subtitle, description, url, image, tags, meta, sort_order, is_visible, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const inserts = seeds.map((seed) =>
      stmt.bind(
        seed.kind,
        seed.title,
        seed.subtitle,
        seed.description,
        seed.url,
        seed.image,
        JSON.stringify(seed.tags),
        JSON.stringify(seed.meta ?? {}),
        seed.sort_order,
        1,
        now,
        now,
      ),
    );
    if (db.batch) await db.batch(inserts);
    else for (const insert of inserts) await insert.run();
    return jsonResponse({ ok: true, imported: seeds.length }, 201);
  } catch (error) {
    console.error("Seed import failed", error);
    return jsonResponse({ error: "Failed to import seeds." }, 500);
  }
}

async function readSettings(db: D1Database | null): Promise<Record<string, string>> {
  const overrides: Record<string, string> = {};
  if (db) {
    try {
      const res = await db
        .prepare("SELECT key, value FROM site_settings")
        .all<{ key: string; value: string }>();
      for (const row of res.results) {
        if (typeof row.key === "string" && typeof row.value === "string") {
          overrides[row.key] = row.value;
        }
      }
    } catch (error) {
      console.error("Settings read failed, using defaults", error);
    }
  } else {
    Object.assign(overrides, fallbackSettings);
  }
  return mergeSettings(overrides);
}

async function handleSettingsRequest(request: Request, env: unknown): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "GET", ...securityHeaders() },
    });
  }
  const settings = await readSettings(getDb(env));
  return jsonResponse({ settings }, 200, publicCacheHeaders());
}

async function handleAdminSettings(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;

  if (request.method === "GET") {
    return jsonResponse({ settings: await readSettings(getDb(env)) });
  }

  if (request.method === "PUT" || request.method === "POST") {
    const grant = await requireGrant(request, env, user);
    if (grant instanceof Response) return grant;
    const body = ((await readJson(request)) ?? {}) as Record<string, unknown>;
    let updates: { key: string; value: string }[];
    if (body.updates !== undefined) {
      if (!body.updates || typeof body.updates !== "object" || Array.isArray(body.updates)) {
        return jsonResponse({ error: "updates must be an object of setting values." }, 400);
      }
      updates = [];
      for (const [key, value] of Object.entries(body.updates as Record<string, unknown>)) {
        const validated = validateSettingValue(key, value);
        if (!validated.ok) return jsonResponse({ error: validated.error }, 400);
        updates.push({ key, value: validated.value });
      }
    } else {
      const key = typeof body.key === "string" ? body.key : "";
      const validated = validateSettingValue(key, body.value);
      if (!validated.ok) return jsonResponse({ error: validated.error }, 400);
      updates = [{ key, value: validated.value }];
    }
    if (updates.length === 0) return jsonResponse({ ok: true, saved: 0 });
    const db = getDb(env);
    const now = Date.now();
    if (db) {
      try {
        const stmt = db.prepare(
          "INSERT INTO site_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        );
        const statements = updates.map((u) => stmt.bind(u.key, u.value, now));
        if (db.batch) await db.batch(statements);
        else for (const s of statements) await s.run();
        return jsonResponse({ ok: true, saved: updates.length });
      } catch (error) {
        console.error("Settings save failed", error);
        return jsonResponse({ error: "Failed to save settings." }, 500);
      }
    }
    for (const u of updates) fallbackSettings[u.key] = u.value;
    return jsonResponse({ ok: true, saved: updates.length });
  }

  return new Response("Method not allowed", {
    status: 405,
    headers: { allow: "GET, PUT", ...securityHeaders() },
  });
}

async function handleAdminSettingDelete(
  request: Request,
  env: unknown,
  key: string,
): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  if (!isSettingKey(key)) return jsonResponse({ error: "Unknown setting key." }, 400);
  const grant = await requireGrant(request, env, user);
  if (grant instanceof Response) return grant;
  const db = getDb(env);
  if (db) {
    try {
      await db.prepare("DELETE FROM site_settings WHERE key = ?").bind(key).run();
      return jsonResponse({ ok: true });
    } catch (error) {
      console.error("Settings reset failed", error);
      return jsonResponse({ error: "Failed to reset setting." }, 500);
    }
  }
  delete fallbackSettings[key];
  return jsonResponse({ ok: true });
}

async function handleAdminPassword(request: Request, env: unknown): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (user instanceof Response) return user;
  if (getDb(env) === null) {
    return jsonResponse(
      {
        error:
          "Password change needs D1. Set it up, or rotate ADMIN_PASSWORD_HASH/SALT in .dev.vars.",
      },
      501,
    );
  }
  const grant = await requireGrant(request, env, user);
  if (grant instanceof Response) return grant;
  const body = ((await readJson(request)) ?? {}) as Record<string, unknown>;
  const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
  const newPassword = body.newPassword;
  if (!validateNewPassword(newPassword)) {
    return jsonResponse({ error: PASSWORD_POLICY_MESSAGE }, 400);
  }
  const db = getDb(env)!;
  const admin = await findAdminByUsername(env, user.username);
  if (!admin || !(await verifyPassword(currentPassword, admin.salt, admin.password_hash))) {
    return jsonResponse({ error: "Current password is incorrect." }, 401);
  }
  try {
    const { hash, salt } = await hashPassword(newPassword as string);
    const token = getSessionTokenFromCookie(request);
    const keepHash = token ? await sha256Hex(token).catch(() => "") : "";
    const now = Date.now();
    const statements = [
      db
        .prepare("UPDATE admin_users SET password_hash = ?, salt = ? WHERE id = ?")
        .bind(hash, salt, admin.id),
      db
        .prepare("DELETE FROM admin_sessions WHERE user_id = ? AND token_hash != ?")
        .bind(admin.id, keepHash),
      // A password change ends all step-up grants and pending codes too.
      db.prepare("DELETE FROM admin_grants WHERE user_id = ?").bind(admin.id),
      db.prepare("DELETE FROM admin_otps WHERE user_id = ?").bind(admin.id),
      db.prepare("DELETE FROM admin_grants WHERE expires_at < ?").bind(now),
    ];
    if (db.batch) await db.batch(statements);
    else for (const statement of statements) await statement.run();
  } catch (error) {
    console.error("Password update failed", error);
    return jsonResponse({ error: "Failed to update password." }, 500);
  }
  return jsonResponse({ ok: true }, 200, {
    "set-cookie": buildClearedGrantCookie(isSecureRequest(request)),
  });
}

async function handleAdminRequest(request: Request, env: unknown): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/api/admin/status" && request.method === "GET") {
    const db = getDb(env);
    let metaReady = true;
    if (db) {
      // Migration 0002 adds the meta column + site_settings. If it hasn't
      // been applied, content writes fail while reads fall back to seeds —
      // surface that explicitly instead of failing opaquely in /admin.
      try {
        await db.prepare("SELECT meta FROM content_items LIMIT 1").first();
      } catch {
        metaReady = false;
      }
    }
    // localFallback/stepUp describe auth posture — only expose to a signed-in
    // admin, never to an anonymous caller probing the deployment.
    const authed = (await requireAdmin(request, env)) instanceof Response ? false : true;
    return jsonResponse({
      db: Boolean(db),
      hasAdmin: await hasAnyAdmin(env),
      metaReady,
      ...(authed ? { stepUp: Boolean(db), localFallback: isLocalDevFallback(env) } : {}),
    });
  }
  if (path === "/api/admin/login" && request.method === "POST") {
    return handleAdminLogin(request, env);
  }
  if (path === "/api/admin/logout" && request.method === "POST") {
    await destroySession(request, env);
    await destroyGrant(request, env);
    const secure = isSecureRequest(request);
    // Two cookies: Headers.append keeps them as separate Set-Cookie lines
    // (comma-joining would corrupt them — browsers never split that).
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      ...securityHeaders(),
    });
    headers.append("set-cookie", buildClearedSessionCookie(secure));
    headers.append("set-cookie", buildClearedGrantCookie(secure));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }
  if (path === "/api/admin/otp/request" && request.method === "POST") {
    return handleOtpRequest(request, env);
  }
  if (path === "/api/admin/otp/verify" && request.method === "POST") {
    return handleOtpVerify(request, env);
  }
  if (path === "/api/admin/otp/status" && request.method === "GET") {
    return handleOtpStatus(request, env);
  }
  if (path === "/api/admin/otp/revoke" && request.method === "POST") {
    return handleOtpRevoke(request, env);
  }
  if (path === "/api/admin/me" && request.method === "GET") {
    const user = await requireAdmin(request, env);
    if (user instanceof Response) return user;
    return jsonResponse({ user });
  }
  if (path === "/api/admin/items" && (request.method === "GET" || request.method === "POST")) {
    return handleAdminItems(request, env, url);
  }
  if (path === "/api/admin/messages" && request.method === "GET") {
    return handleAdminMessages(request, env);
  }
  const messageMatch = path.match(/^\/api\/admin\/messages\/([^/]+)$/);
  if (messageMatch && request.method === "DELETE") {
    let idStr: string;
    try {
      idStr = decodeURIComponent(messageMatch[1]!);
    } catch {
      return jsonResponse({ error: "Invalid id encoding." }, 400);
    }
    return handleAdminMessageDelete(request, env, idStr);
  }
  if (path === "/api/admin/reorder" && request.method === "POST") {
    return handleAdminReorder(request, env);
  }
  if (path === "/api/admin/seed-import" && request.method === "POST") {
    return handleAdminSeedImport(request, env);
  }
  if (path === "/api/admin/settings" && ["GET", "PUT", "POST"].includes(request.method)) {
    return handleAdminSettings(request, env);
  }
  if (path === "/api/admin/password" && (request.method === "PUT" || request.method === "POST")) {
    return handleAdminPassword(request, env);
  }
  if (path === "/api/admin/upload" && request.method === "POST") {
    return handleAdminUpload(request, env);
  }
  const itemMatch = path.match(/^\/api\/admin\/items\/([^/]+)$/);
  if (itemMatch && (request.method === "PUT" || request.method === "DELETE")) {
    let idStr: string;
    try {
      idStr = decodeURIComponent(itemMatch[1]!);
    } catch {
      return jsonResponse({ error: "Invalid id encoding." }, 400);
    }
    return handleAdminItemById(request, env, idStr);
  }
  const settingMatch = path.match(/^\/api\/admin\/settings\/([^/]+)$/);
  if (settingMatch && request.method === "DELETE") {
    let key: string;
    try {
      key = decodeURIComponent(settingMatch[1]!);
    } catch {
      return jsonResponse({ error: "Invalid key encoding." }, 400);
    }
    return handleAdminSettingDelete(request, env, key);
  }
  return jsonResponse({ error: "Not found." }, 404);
}

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then((m) => {
      const entry = (m as { default?: ServerEntry }).default;
      return entry ?? (m as unknown as ServerEntry);
    });
  }
  return serverEntryPromise;
}

function brandedErrorResponse(): Response {
  return new Response(renderErrorPage(), {
    status: 500,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Error page has inline <style>/onclick and no nonce — use the
      // 'unsafe-inline' fallback policy, marked so the SSR path keeps it.
      "x-csp-inline-fallback": "1",
      ...securityHeaders(),
    },
  });
}

function isCatastrophicSsrErrorBody(body: string, responseStatus: number): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return false;
  }

  if (!payload || Array.isArray(payload) || typeof payload !== "object") {
    return false;
  }

  const fields = payload as Record<string, unknown>;
  const expectedKeys = new Set(["message", "status", "unhandled"]);
  if (!Object.keys(fields).every((key) => expectedKeys.has(key))) {
    return false;
  }

  return (
    fields.unhandled === true &&
    fields.message === "HTTPError" &&
    (fields.status === undefined || fields.status === responseStatus)
  );
}

async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isCatastrophicSsrErrorBody(body, response.status)) {
    return response;
  }

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return brandedErrorResponse();
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    let isApiRequest = false;
    try {
      const url = new URL(request.url);
      isApiRequest = url.pathname === "/api" || url.pathname.startsWith("/api/");
      if (url.pathname === ROBOTS_PATH) {
        return robotsResponse();
      }
      if (url.pathname === SITEMAP_PATH) {
        return await sitemapResponse(env);
      }
      if (url.pathname === RSS_PATH) {
        return await rssResponse(env);
      }
      if (url.pathname === STATUS_API_PATH) {
        if (request.method !== "GET") {
          return new Response("Method not allowed", {
            status: 405,
            headers: { allow: "GET", ...securityHeaders() },
          });
        }
        return await handleStatusRequest();
      }
      if (url.pathname === "/media" || url.pathname.startsWith("/media/")) {
        let key: string;
        try {
          key = decodeURIComponent(url.pathname.slice("/media/".length));
        } catch {
          return jsonResponse({ error: "Invalid key encoding." }, 400);
        }
        return await handleMediaRequest(request, env, key);
      }
      if (url.pathname === CONTACT_API_PATH) {
        return await handleContactRequest(request, env);
      }
      if (url.pathname === CONTENT_API_PATH) {
        return await handleContentRequest(request, env);
      }
      if (url.pathname === SETTINGS_API_PATH) {
        return await handleSettingsRequest(request, env);
      }
      if (
        url.pathname === ADMIN_API_PREFIX.slice(0, -1) ||
        url.pathname.startsWith(ADMIN_API_PREFIX)
      ) {
        // Normalize "/api/admin" -> status 404 shape instead of SSR.
        if (url.pathname === "/api/admin") {
          return jsonResponse({ error: "Not found." }, 404, noStoreHeaders());
        }
        // Every admin API response is authenticated/mutating — never let a
        // browser, proxy or CDN cache it (sessions, inbox, settings, items).
        return withNoStore(await handleAdminRequest(request, env));
      }

      const nonce = generateCspNonce();
      const ssrRequest = buildSsrRequest(request, nonce);
      const reader = await lookupReaderItem(env, url.pathname);
      const handler = await getServerEntry();
      const response = await handler.fetch(ssrRequest, env, ctx);
      const normalized = await normalizeCatastrophicSsrResponse(response);
      let statusAdjusted =
        reader.state === "missing"
          ? new Response(normalized.body, {
              status: 404,
              headers: new Headers(normalized.headers),
            })
          : normalized;
      if (reader.state === "found" && statusAdjusted.status === 200) {
        statusAdjusted = await injectReaderMetadata(
          statusAdjusted,
          reader.kind,
          reader.item,
          nonce,
        );
      }
      const inlineFallback = statusAdjusted.headers.get("x-csp-inline-fallback") === "1";
      const isAdminPage = url.pathname === "/admin" || url.pathname.startsWith("/admin/");
      const cacheSafe = isAdminPage ? withNoStore(statusAdjusted) : statusAdjusted;
      return withSecurityHeaders(cacheSafe, inlineFallback ? undefined : nonce);
    } catch (error) {
      console.error(error);
      if (isApiRequest) {
        return jsonResponse({ error: "Internal server error." }, 500, noStoreHeaders());
      }
      return brandedErrorResponse();
    }
  },
};
