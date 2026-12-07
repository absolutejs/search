import { expect, test } from "bun:test";
import {
  createRobotsPolicy,
  mapWebsite,
  parseRobots,
  readWebpage,
  readWebsite,
  robotsAllows,
  robotsProductToken,
  type fetchPublicWebResource,
} from "../src/web";

const USER_AGENT = "AbsoluteJSReader/1.0 (+https://example.org/bot)";

type Page = { body: string; status?: number; type?: string };
const site = (pages: Record<string, Page>, seen: string[] = []) =>
  (async (url: string, options?: { headers?: Record<string, string> }) => {
    seen.push(`${url} ${options?.headers?.["user-agent"] ?? "-"}`);
    const page = pages[url];
    return {
      body: new TextEncoder().encode(page?.body ?? "missing"),
      headers: { "content-type": page?.type ?? "text/html" },
      redirects: [],
      status: page ? (page.status ?? 200) : 404,
      url,
    };
  }) as unknown as typeof fetchPublicWebResource;

const article = (title: string) =>
  `<html><head><title>${title}</title></head><body><main><p>${"Readable article text. ".repeat(30)}</p></main></body></html>`;

test("the product token is the user agent's first word", () => {
  expect(robotsProductToken(USER_AGENT)).toBe("absolutejsreader");
});

test("the group naming the reader wins over *, and the longest rule decides", () => {
  const rules = parseRobots(
    [
      "User-agent: *",
      "Disallow: /",
      "",
      "User-agent: OtherBot",
      "User-agent: AbsoluteJSReader",
      "Disallow: /private",
      "Allow: /private/press",
      "Disallow: /*.pdf$",
      "Sitemap: https://example.com/sitemap.xml",
    ].join("\n"),
    "absolutejsreader",
  );
  expect(rules.sitemaps).toEqual(["https://example.com/sitemap.xml"]);
  expect(robotsAllows(rules, "https://example.com/")).toBe(true);
  expect(robotsAllows(rules, "https://example.com/private/x")).toBe(false);
  expect(robotsAllows(rules, "https://example.com/private/press/a")).toBe(true);
  expect(robotsAllows(rules, "https://example.com/files/a.pdf")).toBe(false);
  expect(robotsAllows(rules, "https://example.com/files/a.pdf?x=1")).toBe(true);
});

test("an Allow wins a tie, an empty Disallow allows everything, and * applies when unnamed", () => {
  const tie = parseRobots(
    "User-agent: *\nDisallow: /page\nAllow: /page",
    "absolutejsreader",
  );
  expect(robotsAllows(tie, "https://example.com/page")).toBe(true);
  const open = parseRobots("User-agent: *\nDisallow:", "absolutejsreader");
  expect(robotsAllows(open, "https://example.com/anything")).toBe(true);
  const closed = parseRobots("User-agent: *\nDisallow: /", "absolutejsreader");
  expect(robotsAllows(closed, "https://example.com/anything")).toBe(false);
  expect(robotsAllows(closed, "https://example.com/robots.txt")).toBe(true);
});

test("no robots.txt allows reading; one that fails refuses the whole site", async () => {
  const missing = createRobotsPolicy({
    fetchResource: site({}),
    userAgent: USER_AGENT,
  });
  expect(await missing.allows("https://example.com/a")).toBe(true);
  const failing = createRobotsPolicy({
    fetchResource: site({
      "https://example.com/robots.txt": { body: "down", status: 503 },
    }),
    userAgent: USER_AGENT,
  });
  expect(await failing.allows("https://example.com/a")).toBe(false);
  const unreachable = createRobotsPolicy({
    fetchResource: (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetchPublicWebResource,
    userAgent: USER_AGENT,
  });
  expect(await unreachable.allows("https://example.com/a")).toBe(false);
});

test("each site's robots.txt is fetched once while cached, with the declared user agent", async () => {
  const seen: string[] = [];
  let now = 0;
  const policy = createRobotsPolicy({
    cacheMs: 1_000,
    fetchResource: site(
      {
        "https://example.com/robots.txt": {
          body: "User-agent: *\nDisallow: /x",
          type: "text/plain",
        },
      },
      seen,
    ),
    now: () => now,
    userAgent: USER_AGENT,
  });
  await policy.allows("https://example.com/a");
  await policy.allows("https://example.com/x");
  expect(seen).toEqual([`https://example.com/robots.txt ${USER_AGENT}`]);
  now = 2_000;
  await policy.allows("https://example.com/a");
  expect(seen).toHaveLength(2);
});

test("a refused page is never fetched or rendered", async () => {
  const seen: string[] = [];
  const fetchResource = site(
    {
      "https://example.com/robots.txt": {
        body: "User-agent: *\nDisallow: /private",
        type: "text/plain",
      },
      "https://example.com/private": { body: article("Private") },
    },
    seen,
  );
  let rendered = false;
  const result = await readWebpage({
    fetchResource,
    render: async () => {
      rendered = true;
      throw new Error("not reached");
    },
    robots: createRobotsPolicy({ fetchResource, userAgent: USER_AGENT }),
    url: "https://example.com/private",
  });
  expect(result.status).toBe("error");
  expect(result.error?.code).toBe("robots_disallowed");
  expect(rendered).toBe(false);
  expect(seen).toEqual([`https://example.com/robots.txt ${USER_AGENT}`]);
});

test("an allowed page is read with the declared user agent", async () => {
  const seen: string[] = [];
  const fetchResource = site(
    {
      "https://example.com/robots.txt": {
        body: "User-agent: *\nDisallow: /private",
        type: "text/plain",
      },
      "https://example.com/post": { body: article("Post") },
    },
    seen,
  );
  const result = await readWebpage({
    fetchResource,
    robots: createRobotsPolicy({ fetchResource, userAgent: USER_AGENT }),
    url: "https://example.com/post",
  });
  expect(result.status).toBe("ok");
  expect(result.title).toBe("Post");
  expect(seen).toContain(`https://example.com/post ${USER_AGENT}`);
});

test("a browser render that lands on a refused page is discarded", async () => {
  const fetchResource = site({
    "https://example.com/robots.txt": {
      body: "User-agent: *\nDisallow: /private",
      type: "text/plain",
    },
    "https://example.com/app": {
      body: "<html><body><div id=root></div></body></html>",
    },
  });
  const result = await readWebpage({
    fetchResource,
    render: async () => ({
      html: article("Secret"),
      status: 200,
      url: "https://example.com/private/page",
    }),
    robots: createRobotsPolicy({ fetchResource, userAgent: USER_AGENT }),
    url: "https://example.com/app",
  });
  expect(result.error?.code).toBe("robots_disallowed");
  expect(result.text).toBe("");
});

test("a site read follows only the links the rules allow", async () => {
  const fetchResource = site({
    "https://example.com/robots.txt": {
      body: "User-agent: *\nDisallow: /about",
      type: "text/plain",
    },
    "https://example.com/": {
      body: `<html><head><title>Home</title></head><body><main><p>${"Home text. ".repeat(40)}</p><a href="/about">About us</a><a href="/services">Services</a></main></body></html>`,
    },
    "https://example.com/about": { body: article("About") },
    "https://example.com/services": { body: article("Services") },
  });
  const result = await readWebsite({
    fetchResource,
    maxPages: 4,
    robots: createRobotsPolicy({ fetchResource, userAgent: USER_AGENT }),
    url: "https://example.com/",
  });
  const read = result.pages
    .filter((page) => page.status === "ok")
    .map((page) => page.finalUrl);
  expect(read).toContain("https://example.com/services");
  expect(read).not.toContain("https://example.com/about");
});

test("a map leaves out refused pages and uses the sitemaps robots.txt names", async () => {
  const fetchResource = site({
    "https://example.com/robots.txt": {
      body: "User-agent: *\nDisallow: /drafts\nSitemap: https://example.com/s.xml",
      type: "text/plain",
    },
    "https://example.com/s.xml": {
      body: "<urlset><url><loc>https://example.com/a</loc></url><url><loc>https://example.com/drafts/b</loc></url></urlset>",
      type: "application/xml",
    },
  });
  const result = await mapWebsite({
    fetchResource,
    robots: createRobotsPolicy({ fetchResource, userAgent: USER_AGENT }),
    url: "https://example.com/",
  });
  expect(result.sitemaps).toEqual(["https://example.com/s.xml"]);
  expect(result.urls).toEqual(["https://example.com/a"]);
});
