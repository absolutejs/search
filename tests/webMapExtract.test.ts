import { expect, test } from "bun:test";
import { Type } from "@sinclair/typebox";
import {
  extractWebpage,
  mapWebsite,
  type fetchPublicWebResource,
} from "../src/web";

const site = (pages: Record<string, { type: string; body: string }>) =>
  (async (url: string) => {
    const page = pages[url];
    return {
      body: new TextEncoder().encode(page?.body ?? "missing"),
      headers: { "content-type": page?.type ?? "text/plain" },
      redirects: [],
      status: page ? 200 : 404,
      url,
    };
  }) as unknown as typeof fetchPublicWebResource;

test("maps a site from the sitemaps robots.txt names, following an index", async () => {
  const result = await mapWebsite({
    fetchResource: site({
      "https://example.com/robots.txt": {
        body: "User-agent: *\nSitemap: https://example.com/index.xml\nSitemap: https://evil.test/s.xml",
        type: "text/plain",
      },
      "https://example.com/index.xml": {
        body: "<sitemapindex><sitemap><loc>https://example.com/pages.xml</loc></sitemap></sitemapindex>",
        type: "application/xml",
      },
      "https://example.com/pages.xml": {
        body: "<urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/a?x=1&amp;y=2</loc></url><url><loc>https://other.test/b</loc></url></urlset>",
        type: "application/xml",
      },
    }),
    url: "https://example.com/",
  });
  expect(result.source).toBe("sitemap");
  expect(result.sitemaps).toEqual([
    "https://example.com/index.xml",
    "https://example.com/pages.xml",
  ]);
  expect(result.urls).toEqual([
    "https://example.com/",
    "https://example.com/a?x=1&y=2",
  ]);
});

test("caps the map and says it was cut short", async () => {
  const locs = Array.from(
    { length: 10 },
    (_, index) => `<url><loc>https://example.com/p${index}</loc></url>`,
  ).join("");
  const result = await mapWebsite({
    fetchResource: site({
      "https://example.com/sitemap.xml": {
        body: `<urlset>${locs}</urlset>`,
        type: "application/xml",
      },
    }),
    maxUrls: 3,
    url: "https://example.com/",
  });
  expect(result.urls).toHaveLength(3);
  expect(result.truncated).toBe(true);
});

test("without a sitemap the home page's same-origin links are the map", async () => {
  const result = await mapWebsite({
    fetchResource: site({
      "https://example.com/": {
        body: `<html><body><main><p>${"Welcome to our company. ".repeat(30)}</p><a href="/about">About</a><a href="https://other.test/x">Other</a></main></body></html>`,
        type: "text/html",
      },
    }),
    url: "https://example.com/",
  });
  expect(result.source).toBe("links");
  expect(result.urls).toContain("https://example.com/about");
  expect(result.urls.some((url) => url.startsWith("https://other.test"))).toBe(
    false,
  );
});

const schema = Type.Object({ name: Type.String(), employees: Type.Number() });
const page = site({
  "https://example.com/": {
    body: `<html><head><title>Acme</title></head><body><main><p>${"Acme employs 40 people building tools. ".repeat(12)}</p></main></body></html>`,
    type: "text/html",
  },
});

test("extract returns schema-checked data from the page text", async () => {
  let seen = "";
  const result = await extractWebpage({
    extract: async ({ text }) => {
      seen = text;
      return { employees: 40, name: "Acme" };
    },
    fetchResource: page,
    schema,
    url: "https://example.com/",
  });
  expect(seen).toContain("Acme employs 40 people");
  expect(result.status).toBe("ok");
  if (result.status === "ok") expect(result.data.employees).toBe(40);
});

test("extract refuses an answer that does not match the schema", async () => {
  const result = await extractWebpage({
    extract: async () => ({ employees: "forty", name: "Acme" }),
    fetchResource: page,
    schema,
    url: "https://example.com/",
  });
  expect(result.status).toBe("error");
  if (result.status === "error") {
    expect(result.error.code).toBe("schema_mismatch");
    expect(result.received).toEqual({ employees: "forty", name: "Acme" });
  }
});
