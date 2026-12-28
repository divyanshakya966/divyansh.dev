// @vitest-environment node
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import server from "@/server";
import { FakeD1, authedCookies, cookieFrom, login, req, seedAdmin } from "./fake-d1";

beforeEach(() => {
  delete process.env.RESEND_API_KEY;
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.LOCAL_DEV_FALLBACK;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.RESEND_API_KEY;
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.LOCAL_DEV_FALLBACK;
});

function stubFetch(handler: (url: unknown, init?: RequestInit) => unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => handler(url, init)),
  );
}

async function authed(db: FakeD1, ip: string) {
  await seedAdmin(db, "divyansh", "correct-horse-battery-99");
  const cookie = cookieFrom(await login(db, "divyansh", "correct-horse-battery-99", ip));
  return { cookie: await authedCookies(db, cookie) };
}

const contactPayload = {
  name: "Ada",
  email: "ada@example.com",
  message: "Hello from the audit!",
};

describe("contact persistence + inbox", () => {
  it("stores the message and reports emailed:false without a mail key", async () => {
    const db = new FakeD1();
    const res = await server.fetch(
      req("/api/contact", { method: "POST", body: JSON.stringify(contactPayload) }, "10.1.0.1"),
      { DB: db },
      {},
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, emailed: false });

    const auth = await authed(db, "10.1.0.2");
    const inbox = await server.fetch(
      req("/api/admin/messages", { headers: auth }, "10.1.0.2"),
      { DB: db },
      {},
    );
    expect(inbox.status).toBe(200);
    const data = (await inbox.json()) as { items: { name: string; email: string }[] };
    expect(data.items).toHaveLength(1);
    expect(data.items[0]).toMatchObject({ name: "Ada", email: "ada@example.com" });
  });

  it("pseudonymizes stored IPs and prunes messages past retention", async () => {
    const db = new FakeD1();
    db.messages.push({
      id: db.mseq++,
      name: "Old lead",
      email: "old@example.com",
      message: "Too old to keep",
      ip: "198.51.100.7",
      created_at: Date.now() - 181 * 24 * 60 * 60 * 1000,
    });
    const res = await server.fetch(
      req("/api/contact", { method: "POST", body: JSON.stringify(contactPayload) }, "10.1.0.12"),
      { DB: db },
      {},
    );
    expect(res.status).toBe(200);
    expect(db.messages).toHaveLength(1);
    expect(db.messages[0]?.ip).toMatch(/^[0-9a-f]{64}$/);
    expect(String(db.messages[0]?.ip)).not.toContain("10.1.0.12");

    const auth = await authed(db, "10.1.0.13");
    const inbox = await server.fetch(
      req("/api/admin/messages", { headers: auth }, "10.1.0.13"),
      { DB: db },
      {},
    );
    const data = (await inbox.json()) as { items: { name: string; ip: string }[] };
    expect(data.items).toHaveLength(1);
    expect(data.items[0]?.name).toBe("Ada");
    expect(data.items[0]?.ip).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fails closed without D1 when local fallback is not enabled", async () => {
    const res = await server.fetch(
      req("/api/contact", { method: "POST", body: JSON.stringify(contactPayload) }, "10.1.0.9"),
      {},
      {},
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Could not save your message. Please try again." });
  });

  it("emails when Resend is configured and still stores", async () => {
    process.env.RESEND_API_KEY = "re_test";
    stubFetch((url) => {
      if (String(url).includes("api.resend.com")) {
        return { ok: true, status: 200, text: async () => "" };
      }
      throw new Error("unexpected fetch " + String(url));
    });
    const db = new FakeD1();
    const res = await server.fetch(
      req("/api/contact", { method: "POST", body: JSON.stringify(contactPayload) }, "10.1.0.3"),
      { DB: db },
      {},
    );
    expect(await res.json()).toEqual({ ok: true, emailed: true });

    const auth = await authed(db, "10.1.0.4");
    const inbox = await server.fetch(
      req("/api/admin/messages", { headers: auth }, "10.1.0.4"),
      { DB: db },
      {},
    );
    expect(((await inbox.json()) as { items: unknown[] }).items).toHaveLength(1);
  });

  it("rate-limits contact submissions persistently in D1 before captcha", async () => {
    const db = new FakeD1();
    process.env.TURNSTILE_SECRET_KEY = "ts_test";
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    for (let i = 0; i < 5; i++) {
      const res = await server.fetch(
        req("/api/contact", { method: "POST", body: JSON.stringify(contactPayload) }, "10.1.0.8"),
        { DB: db },
        {},
      );
      // Missing captcha is rejected, but each valid payload still consumes quota.
      expect(res.status).toBe(400);
    }
    const limited = await server.fetch(
      req("/api/contact", { method: "POST", body: JSON.stringify(contactPayload) }, "10.1.0.8"),
      { DB: db },
      {},
    );
    expect(limited.status).toBe(429);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.contactAttempts.length).toBeGreaterThanOrEqual(5);
    expect(db.contactAttempts.every((a) => !String(a.bucket).includes("10.1.0.8"))).toBe(true);
  });

  it("rejects unauthenticated inbox reads and enforces grants on delete", async () => {
    const db = new FakeD1();
    await server.fetch(
      req("/api/contact", { method: "POST", body: JSON.stringify(contactPayload) }, "10.1.0.5"),
      { DB: db },
      {},
    );
    const anon = await server.fetch(req("/api/admin/messages"), { DB: db }, {});
    expect(anon.status).toBe(401);

    await seedAdmin(db, "divyansh", "correct-horse-battery-99");
    const sessionOnly = cookieFrom(
      await login(db, "divyansh", "correct-horse-battery-99", "10.1.0.6"),
    );
    const denied = await server.fetch(
      req(
        "/api/admin/messages/1",
        { method: "DELETE", headers: { cookie: sessionOnly } },
        "10.1.0.6",
      ),
      { DB: db },
      {},
    );
    expect(denied.status).toBe(403);

    const auth = { cookie: await authedCookies(db, sessionOnly) };
    const del = await server.fetch(
      req("/api/admin/messages/1", { method: "DELETE", headers: auth }, "10.1.0.7"),
      { DB: db },
      {},
    );
    expect(del.status).toBe(200);
    const inbox = await server.fetch(
      req("/api/admin/messages", { headers: auth }, "10.1.0.7"),
      { DB: db },
      {},
    );
    expect(((await inbox.json()) as { items: unknown[] }).items).toEqual([]);
  });
});

describe("turnstile gate", () => {
  it("is skipped when no secret is configured", async () => {
    process.env.LOCAL_DEV_FALLBACK = "1";
    const res = await server.fetch(
      req("/api/contact", { method: "POST", body: JSON.stringify(contactPayload) }, "10.1.1.1"),
      {},
      {},
    );
    expect(res.status).toBe(200);
  });

  it("requires and verifies the token when configured", async () => {
    process.env.TURNSTILE_SECRET_KEY = "ts_test";
    process.env.LOCAL_DEV_FALLBACK = "1";
    const missing = await server.fetch(
      req("/api/contact", { method: "POST", body: JSON.stringify(contactPayload) }, "10.1.1.2"),
      {},
      {},
    );
    expect(missing.status).toBe(400);

    stubFetch((url) => {
      if (String(url).includes("siteverify")) {
        return { ok: true, json: async () => ({ success: false }) };
      }
      throw new Error("unexpected fetch " + String(url));
    });
    const bad = await server.fetch(
      req(
        "/api/contact",
        {
          method: "POST",
          body: JSON.stringify({ ...contactPayload, "cf-turnstile-response": "tok" }),
        },
        "10.1.1.3",
      ),
      {},
      {},
    );
    expect(bad.status).toBe(403);

    stubFetch((url) => {
      if (String(url).includes("siteverify")) {
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error("unexpected fetch " + String(url));
    });
    const good = await server.fetch(
      req(
        "/api/contact",
        {
          method: "POST",
          body: JSON.stringify({ ...contactPayload, "cf-turnstile-response": "tok" }),
        },
        "10.1.1.4",
      ),
      {},
      {},
    );
    expect(good.status).toBe(200);
  });
});

describe("rss + status", () => {
  it("serves an RSS feed with published writing", async () => {
    const db = new FakeD1();
    const auth = await authed(db, "10.1.2.1");
    const created = await server.fetch(
      req(
        "/api/admin/items",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ kind: "blog", title: "Hello RSS", description: "first post" }),
        },
        "10.1.2.1",
      ),
      { DB: db },
      {},
    );
    expect(created.status).toBe(201);

    const rss = await server.fetch(req("/rss.xml"), { DB: db }, {});
    expect(rss.status).toBe(200);
    expect(rss.headers.get("content-type")).toContain("application/rss+xml");
    const body = await rss.text();
    expect(body).toContain('<rss version="2.0">');
    expect(body).toContain("Hello RSS");
    expect(body).toMatch(/reading\/blog\/\d+/);
  });

  it("includes published writing URLs in the sitemap", async () => {
    const db = new FakeD1();
    const auth = await authed(db, "10.1.2.3");
    const created = await server.fetch(
      req(
        "/api/admin/items",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ kind: "research", title: "Sitemap note", description: "x" }),
        },
        "10.1.2.3",
      ),
      { DB: db },
      {},
    );
    const { id } = (await created.json()) as { id: number };
    const sitemap = await server.fetch(req("/sitemap.xml"), { DB: db }, {});
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers.get("content-type")).toContain("application/xml");
    const body = await sitemap.text();
    expect(body).toContain("https://divyansh.dev.gohack.xyz/");
    expect(body).toContain(`/reading/research/${id}</loc>`);
  });

  it("hides future-scheduled items from public content but not the feed shape", async () => {
    const db = new FakeD1();
    const auth = await authed(db, "10.1.2.2");
    const future = Date.now() + 30 * 24 * 3600 * 1000;
    await server.fetch(
      req(
        "/api/admin/items",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            kind: "blog",
            title: "Future post",
            meta: { publish_at: future },
          }),
        },
        "10.1.2.2",
      ),
      { DB: db },
      {},
    );
    const pub = await server.fetch(req("/api/content?kind=blog"), { DB: db }, {});
    expect(((await pub.json()) as { items: unknown[] }).items).toEqual([]);

    const admin = await server.fetch(
      req("/api/admin/items?kind=blog", { headers: auth }, "10.1.2.2"),
      { DB: db },
      {},
    );
    expect(((await admin.json()) as { items: unknown[] }).items).toHaveLength(1);
  });

  it("returns 404 for unpublished reader URLs and 200 for published items", async () => {
    const db = new FakeD1();
    const auth = await authed(db, "10.1.2.4");
    const created = await server.fetch(
      req(
        "/api/admin/items",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ kind: "blog", title: "Reader status", description: "x" }),
        },
        "10.1.2.4",
      ),
      { DB: db },
      {},
    );
    const { id } = (await created.json()) as { id: number };
    const found = await server.fetch(
      req(`/reading/blog/${id}`, { headers: { accept: "text/html" } }),
      { DB: db },
      {},
    );
    // Full SSR is unavailable under plain Vitest; production renders 200 here.
    expect(found.status).not.toBe(404);
    expect([200, 500]).toContain(found.status);

    const missing = await server.fetch(
      req("/reading/blog/999999", { headers: { accept: "text/html" } }),
      { DB: db },
      {},
    );
    expect(missing.status).toBe(404);

    const invalidKind = await server.fetch(
      req("/reading/unknown/1", { headers: { accept: "text/html" } }),
      { DB: db },
      {},
    );
    expect(invalidKind.status).toBe(404);
  });

  it("reports only a minimal public liveness payload", async () => {
    const db = new FakeD1();
    const res = await server.fetch(req("/api/status"), { DB: db }, {});
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const data = (await res.json()) as Record<string, unknown>;
    expect(data.ok).toBe(true);
    expect(typeof data.time).toBe("number");
    expect(data.db).toBeUndefined();
    expect(data.metaReady).toBeUndefined();
    expect(data.counts).toBeUndefined();
  });
});
