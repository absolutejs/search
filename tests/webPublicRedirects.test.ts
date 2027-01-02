import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser } from "playwright-core";
import { mapWebsite, readWebpage, type WebFetchResult } from "../src/web";
import {
  createPlaywrightWebRenderer,
  guardPublicBrowserContext,
  type PublicBrowserResponse,
} from "../src/web/playwright";
import {
  fetchPublicWebResource,
  webRedirectGuard,
  type WebFetchOptions,
} from "../src/web/transport";

const START = "https://site.example/";
const LANDING = "https://www.landing.example/home";
const SENTENCE = "A readable article about responsible website reading. ";
const page = (extra = "") =>
  `<!doctype html><html><head><title>Landing</title></head><body><p>${SENTENCE.repeat(12)}</p>${extra}</body></html>`;

type Answer = { body?: string; headers?: Record<string, string>; status?: number };
/** A made-up web: anything not listed goes through the real transport, so a
 * private address is refused by the code that refuses it in production. */
const web = (answers: Record<string, Answer>) => {
  const seen: Array<{ options: WebFetchOptions; url: string }> = [];
  const fetchResource = async (
    url: string,
    options: WebFetchOptions = {},
  ): Promise<WebFetchResult> => {
    seen.push({ options, url });
    const answer = answers[url];
    if (!answer) return fetchPublicWebResource(url, options);
    return {
      body: new TextEncoder().encode(answer.body ?? ""),
      headers: { "content-type": "text/html", ...answer.headers },
      status: answer.status ?? 200,
      url,
    };
  };
  return { fetchResource, seen, urls: () => seen.map(({ url }) => url) };
};
const to = (location: string, status = 302): Answer => ({
  headers: { location },
  status,
});

let hits: string[] = [];
const secret = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    hits.push(new URL(request.url).pathname);
    return new Response("private", { headers: { "content-type": "text/html" } });
  },
});
const PRIVATE = [
  `http://127.0.0.1:${secret.port}/meta`,
  "http://127.0.0.1/meta",
  "http://169.254.169.254/latest/meta-data",
  "http://10.0.0.5/",
  "http://[::1]/",
  "http://localhost/",
  "http://box.internal/",
  "file:///etc/passwd",
];
let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser.close();
  secret.stop(true);
});
const guarded = async (
  fetchResource: typeof fetchPublicWebResource,
  onResponse?: (response: PublicBrowserResponse) => void,
) => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const guard = await guardPublicBrowserContext(context, {
    fetchResource,
    maxBytes: 5_000_000,
    maxRequests: 60,
    maxResponseBytes: 1_000_000,
    onResponse,
    signal: AbortSignal.timeout(20_000),
  });
  return { context, guard, page: await context.newPage() };
};

test("public mode follows any public address, never a private one, and never replays a write", () => {
  const guard = webRedirectGuard("public");
  expect(guard(START, LANDING).crossed).toBeTrue();
  expect(guard("http://site.example/", START).crossed).toBeTrue();
  expect(guard(START, "/next").crossed).toBeFalse();
  expect(guard(START, LANDING, "POST", 303).method).toBe("GET");
  for (const status of [307, 308])
    expect(() => guard(START, LANDING, "POST", status)).toThrow();
  for (const url of PRIVATE) expect(() => guard(START, url)).toThrow();
  expect(() => guard(START, "https://name:word@landing.example")).toThrow();
});

test("a page read follows a redirect to another site in public mode only", async () => {
  const { fetchResource } = web({
    [START]: to(LANDING),
    [LANDING]: { body: page() },
  });
  const follow = async (url: string, options: WebFetchOptions = {}) => {
    const first = await fetchResource(url, options);
    const next = first.headers.location;
    if (!next) return first;
    return {
      ...(await fetchResource(next, options)),
      redirects: [{ from: url, kind: "http" as const, to: next }],
    };
  };
  const strict = await readWebpage({ fetchResource: follow, url: START });
  expect(strict.error?.code).toBe("blocked_url");
  const open = await readWebpage({
    allowedRedirectOrigins: "public",
    fetchResource: follow,
    url: START,
  });
  expect(open.status).toBe("ok");
  expect(open.finalUrl).toBe(LANDING);
  const map = await mapWebsite({
    allowedRedirectOrigins: "public",
    fetchResource: follow,
    url: START,
  });
  expect(map).toBeDefined();
});

test("the renderer reads a page that redirects and loads its files elsewhere", async () => {
  const site = web({
    [START]: to(LANDING),
    [LANDING]: {
      body: page('<div id="late"></div><script src="https://cdn.example/a.js"></script>'),
    },
    "https://cdn.example/a.js": to("https://files.example/b.js"),
    "https://files.example/b.js": {
      body: 'document.querySelector("#late").textContent="Loaded from another site"',
      headers: { "content-type": "text/javascript" },
    },
  });
  const renderer = createPlaywrightWebRenderer({ fetchResource: site.fetchResource });
  try {
    const result = await renderer.render(START, {
      allowedRedirectOrigins: "public",
      signal: AbortSignal.timeout(15_000),
    });
    expect(result.url).toBe(LANDING);
    expect(result.text).toContain("Loaded from another site");
    expect(result.redirects).toEqual([
      { from: START, kind: "http", status: 302, to: LANDING },
    ]);
  } finally {
    await renderer.close();
  }
}, 25_000);

test("a page with a 3D scene is read without drawing it", async () => {
  const site = web({
    [START]: {
      body: page(
        '<p id="scene"></p><script>document.querySelector("#scene").textContent=document.createElement("canvas").getContext("webgl")?"Drew in 3D":"Went without 3D"</script>',
      ),
    },
  });
  const renderer = createPlaywrightWebRenderer({ fetchResource: site.fetchResource });
  try {
    const result = await renderer.render(START, {
      signal: AbortSignal.timeout(15_000),
    });
    expect(result.text).toContain("Went without 3D");
  } finally {
    await renderer.close();
  }
}, 25_000);

test("a page sent to a private address never reaches it", async () => {
  hits = [];
  for (const target of PRIVATE) {
    const { context, guard, page: tab } = await guarded(
      web({ [START]: to(target) }).fetchResource,
    );
    await expect(guard.goto(tab, START, { timeout: 5_000 })).rejects.toThrow();
    await context.close();
  }
  expect(hits).toEqual([]);
}, 40_000);

test("nothing a page does by itself reaches a private address", async () => {
  hits = [];
  const inside = PRIVATE[0]!;
  const site = web({
    [START]: {
      body: page(
        `<img src="/image"><iframe src="/frame"></iframe><script src="/script"></script>
        <iframe src="${inside}?frame"></iframe><img src="${inside}?image">
        <script>fetch("/data").catch(()=>{});fetch("${inside}?fetch",{mode:"no-cors"}).catch(()=>{});
        setTimeout(()=>{window.open("/popup");location.href="/leave"},300)</script>`,
      ),
    },
    ...Object.fromEntries(
      ["image", "frame", "script", "data", "popup", "leave"].map((name) => [
        START + name,
        to(inside),
      ]),
    ),
  });
  const { context, guard, page: tab } = await guarded(site.fetchResource);
  await guard.goto(tab, START);
  await tab.waitForTimeout(1_500);
  for (const name of ["image", "frame", "script", "data", "leave"])
    expect(site.urls()).toContain(START + name);
  expect(hits).toEqual([]);
  await context.close();
}, 20_000);

test("goto answers with the page it landed on, and links that redirect land too", async () => {
  const served: PublicBrowserResponse[] = [];
  const site = web({
    [START]: to("https://site.example/step", 301),
    "https://site.example/step": to(LANDING),
    [LANDING]: {
      body: page(
        '<img src="https://img.example/a.png"><iframe src="https://embed.example/x"></iframe><a href="/go">Go</a>',
      ),
    },
    "https://img.example/a.png": to("https://store.example/b.png"),
    "https://store.example/b.png": {
      body: "png",
      headers: { "content-type": "image/png" },
    },
    "https://embed.example/x": to("https://embed2.example/y"),
    "https://embed2.example/y": { body: "<p>embedded</p>" },
    "https://www.landing.example/go": to("https://shop.example/?a=1&b=2"),
    "https://shop.example/?a=1&b=2": { body: page("<h1>Shop</h1>") },
    "https://gone.example/": { body: page(), status: 404 },
  });
  const { context, guard, page: tab } = await guarded(
    site.fetchResource,
    (response) => served.push(response),
  );
  const response = await guard.goto(tab, START, { waitUntil: "networkidle" });
  expect(response?.url()).toBe(LANDING);
  expect(response?.ok()).toBeTrue();
  expect(tab.frames().map((frame) => frame.url())).toContain(
    "https://embed2.example/y",
  );
  expect(served.find(({ resourceType }) => resourceType === "image")).toMatchObject(
    { contentType: "image/png", url: "https://img.example/a.png" },
  );
  await tab.click("a");
  await tab.waitForURL("https://shop.example/?a=1&b=2");
  expect(await tab.textContent("h1")).toBe("Shop");
  const missing = await guard.goto(tab, "https://gone.example/");
  expect(missing?.status()).toBe(404);
  await context.close();
}, 20_000);

test("a script can't read another site's bytes as its own unless that site shares them", async () => {
  const site = web({
    [START]: { body: page() },
    "https://site.example/closed": to("https://other.example/closed"),
    "https://other.example/closed": { body: "closed" },
    "https://site.example/open": to("https://other.example/open"),
    "https://other.example/open": {
      body: "open",
      headers: { "access-control-allow-origin": "*" },
    },
  });
  const { context, guard, page: tab } = await guarded(site.fetchResource);
  await guard.goto(tab, START);
  const read = (path: string) =>
    tab.evaluate(
      (target) =>
        fetch(target).then(
          (answer) => answer.text(),
          () => "refused",
        ),
      path,
    );
  expect(await read("/closed")).toBe("refused");
  expect(await read("/open")).toBe("open");
  await context.close();
}, 20_000);

test("a redirect loop and the request budget both end", async () => {
  const loop = web({ [START]: to(START) });
  const first = await guarded(loop.fetchResource);
  await expect(first.guard.goto(first.page, START)).rejects.toMatchObject({
    code: "redirect_limit",
  });
  expect(loop.seen.length).toBeLessThanOrEqual(6);
  await first.context.close();
  const many = web({
    [START]: {
      body: page('<script>for(let i=0;i<200;i++)fetch("/n"+i).catch(()=>{})</script>'),
    },
    ...Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`${START}n${index}`, {}]),
    ),
  });
  const second = await guarded(many.fetchResource);
  await second.guard.goto(second.page, START, { waitUntil: "networkidle" });
  expect(many.seen.length).toBeLessThanOrEqual(60);
  await second.context.close();
}, 25_000);
