// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-start/server-entry", () => ({
  default: {
    fetch: async () =>
      new Response(
        `<html><head><title>Reading | Divyansh Shakya</title><meta name="description" content="old"><meta property="og:title" content="old"><meta property="og:description" content="old"></head><body></body></html>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      ),
  },
}));

import server from "@/server";
import { FakeD1, authedCookies, cookieFrom, login, req, seedAdmin } from "./fake-d1";

describe("reader SSR metadata", () => {
  it("injects the article title, description, and JSON-LD before hydration", async () => {
    const db = new FakeD1();
    await seedAdmin(db, "divyansh", "correct-horse-battery-99");
    const cookie = cookieFrom(await login(db, "divyansh", "correct-horse-battery-99", "10.2.0.1"));
    const auth = { cookie: await authedCookies(db, cookie) };
    const created = await server.fetch(
      req(
        "/api/admin/items",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            kind: "blog",
            title: "Server rendered notes",
            description: "A short summary for search.",
          }),
        },
        "10.2.0.1",
      ),
      { DB: db },
      {},
    );
    const { id } = (await created.json()) as { id: number };

    const res = await server.fetch(
      req(`/reading/blog/${id}`, { headers: { accept: "text/html" } }),
      { DB: db },
      {},
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>Server rendered notes | Divyansh Shakya</title>");
    expect(html).toContain('<meta name="description" content="A short summary for search.">');
    expect(html).toContain(
      '<meta property="og:title" content="Server rendered notes | Divyansh Shakya">',
    );
    expect(html).toContain(
      '<meta property="og:description" content="A short summary for search.">',
    );
    expect(html).toContain('type="application/ld+json"');
    expect(html).toContain('"headline":"Server rendered notes"');
    expect(html).toMatch(/nonce="[^"]+"/);
  });
});
