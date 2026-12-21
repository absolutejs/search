import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createBraveSearch } from "../src/brave";
import { withSearchCache } from "../src/cache";
import {
  clearSearchHealthLog,
  createSearchHealthChecks,
  type SearchHealthCheckName,
  type SearchHealthOptions,
} from "../src/health";
import { recordSearchPageRead } from "../src/healthLog";
import type { SearchProvider } from "../src/types";
import {
  createRobotsPolicy,
  createWebsiteReaderClient,
  readWebpage,
  WebReadError,
} from "../src/web";
import { createPlaywrightWebRenderer } from "../src/web/playwright";

beforeEach(() => clearSearchHealthLog());
afterEach(() => clearSearchHealthLog());

const run = async (
  name: SearchHealthCheckName,
  options: SearchHealthOptions = {},
) => {
  const check = createSearchHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const answering =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  async () =>
    new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json", ...headers },
      status,
    });

const brave = (
  fetcher: () => Promise<Response>,
  options: { apiKey?: string; observe?: () => void } = {},
) =>
  createBraveSearch({
    apiKey: options.apiKey ?? "key",
    fetch: Object.assign(fetcher, { preconnect: () => {} }),
    ...(options.observe && { observe: options.observe }),
  });

const results = {
  type: "search",
  web: {
    results: [
      { description: "A page", title: "Example", url: "https://example.com/" },
    ],
  },
};

const page = (text: string) =>
  new TextEncoder().encode(
    `<!doctype html><html><head><title>t</title></head><body><main>${text}</main></body></html>`,
  );

describe("search health", () => {
  test("quiet is never broken: with nothing searched, every check passes", async () => {
    const checks = createSearchHealthChecks({ graceMs: 0 });
    expect(checks).toHaveLength(8);
    for (const check of checks) {
      const result = await check.check();
      expect([check.name, result.status]).toEqual([check.name, "pass"]);
      expect(check.describe?.source).toBe("@absolutejs/search");
    }
  });

  test("a working search passes and its quota is read", async () => {
    const provider = brave(
      answering(200, results, {
        "x-ratelimit-limit": "1, 2000",
        "x-ratelimit-remaining": "0, 1500",
      }),
    );
    expect((await provider.search({ mode: "web", query: "q" })).status).toBe(
      "ok",
    );
    expect((await run("search_provider")).status).toBe("pass");
    const quota = await run("search_quota");
    expect(quota.status).toBe("pass");
    expect(quota.observed?.brave).toEqual({ limit: 2000, remaining: 1500 });
  });

  test("a quota nearly used up warns", async () => {
    await brave(
      answering(200, results, {
        "x-ratelimit-limit": "1, 2000",
        "x-ratelimit-remaining": "0, 40",
      }),
    ).search({ mode: "web", query: "q" });
    const result = await run("search_quota");
    expect(result.status).toBe("warn");
    expect(result.message).toBe("brave has 40 of 2000 searches left");
  });

  test("a missing key fails at once", async () => {
    await brave(answering(200, results), { apiKey: "" }).search({ query: "q" });
    const result = await run("search_provider");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Searching the web failed: the key is missing or refused",
    );
  });

  test("a used-up quota fails at once", async () => {
    await brave(
      answering(429, { error: { code: "QUOTA_LIMITED", detail: "used up" } }),
    ).search({ query: "q" });
    const result = await run("search_provider");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Searching the web failed: the plan's quota is used up",
    );
  });

  test("a provider that's down warns, then fails three times in a row", async () => {
    const provider = brave(async () => {
      throw new TypeError("fetch failed");
    });
    await provider.search({ query: "q" });
    expect((await run("search_provider")).status).toBe("warn");
    await provider.search({ query: "q" });
    await provider.search({ query: "q" });
    const result = await run("search_provider");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Searching the web failed 3 times in a row: it can't be reached",
    );
  });

  test("a query the provider can't take is the caller's, not a failure", async () => {
    await brave(answering(200, results)).search({
      filters: { includeDomains: ["example.com"] },
      query: "q",
    });
    expect((await run("search_provider")).observed?.failures).toBe(0);
  });

  test("a cache store that fails is a miss: the search still answers", async () => {
    let calls = 0;
    const provider: SearchProvider = {
      name: "fake",
      search: async (request) => {
        calls += 1;
        return {
          attempts: [],
          limitations: [],
          provider: "fake",
          query: request.query,
          sources: [],
          status: "empty",
          version: "1",
        };
      },
      version: "1",
    };
    const cached = withSearchCache(provider, {
      scope: "public",
      store: {
        get: async () => {
          throw new Error("connect ECONNREFUSED");
        },
        set: async () => {
          throw new Error("connect ECONNREFUSED");
        },
      },
    });
    expect((await cached.search({ query: "q" })).status).toBe("empty");
    expect(calls).toBe(1);
    const result = await run("search_cache");
    expect(result.status).toBe("warn");
    expect(result.observed?.failing).toEqual(["get", "set"]);
  });

  test("a throwing observe hook is recorded and still fails the search", async () => {
    const provider = brave(answering(200, results), {
      observe: () => {
        throw new Error("billing down");
      },
    });
    await expect(provider.search({ mode: "web", query: "q" })).rejects.toThrow(
      "billing down",
    );
    const result = await run("search_hooks");
    expect(result.status).toBe("warn");
    expect(result.observed?.failing).toEqual(["observe"]);
  });

  test("a site that is down is the site's problem", async () => {
    for (let index = 0; index < 4; index += 1)
      await readWebpage({
        fetchResource: async () => {
          throw new WebReadError("dns_not_found", "no such host");
        },
        url: "https://gone.example/",
      });
    const result = await run("search_page_reads");
    expect(result.status).toBe("pass");
    expect(result.observed?.unreachable).toBe(1);
  });

  test("most sites unreachable is the network pages are read through", async () => {
    for (const host of ["a", "b", "c", "d", "e"])
      await readWebpage({
        fetchResource: async () => {
          throw new WebReadError("timeout", "timed out");
        },
        url: `https://${host}.example/`,
      });
    await readWebpage({
      fetchResource: async (url) => ({
        body: page("Readable text ".repeat(40)),
        headers: { "content-type": "text/html" },
        status: 200,
        url,
      }),
      url: "https://ok.example/",
    });
    const result = await run("search_page_reads");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "5 of 6 sites can't be reached in the last 15 min: the network pages are read through",
    );
  });

  test("a DNS resolver that can't be reached fails page reads in a row", async () => {
    for (const host of ["a", "b", "c"])
      await readWebpage({
        fetchResource: async () => {
          throw new WebReadError("dns_unavailable", "EAI_AGAIN");
        },
        url: `https://${host}.example/`,
      });
    const result = await run("search_page_reads");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Reading pages failed 3 times in a row: the DNS resolver can't be reached",
    );
  });

  test("reads within one millisecond are still told apart", async () => {
    const at = Date.now();
    recordSearchPageRead("https://a.example/", { ok: true }, at);
    for (const host of ["b", "c", "d"])
      recordSearchPageRead(
        `https://${host}.example/`,
        { code: "renderer_failed", ok: false },
        at,
      );
    const result = await run("search_page_reads");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Reading pages failed 3 times in a row: the browser fails",
    );
    recordSearchPageRead("https://e.example/", { ok: true }, at);
    expect((await run("search_page_reads")).status).toBe("warn");
  });

  test("a cancelled read is not counted", async () => {
    const controller = new AbortController();
    controller.abort();
    await readWebpage({ signal: controller.signal, url: "https://a.example/" });
    expect((await run("search_page_reads")).observed?.reads).toBe(0);
  });

  test("a read whose deadline ran out counts against the site", async () => {
    await readWebpage({
      fetchResource: async () => {
        throw new WebReadError("timeout", "timed out");
      },
      signal: AbortSignal.timeout(0),
      url: "https://slow.example/",
    });
    await Bun.sleep(5);
    expect((await run("search_page_reads")).observed?.reads).toBe(1);
  });

  test("a reader service that is busy or down is recorded", async () => {
    const busy = createWebsiteReaderClient({
      endpoint: "http://reader.internal/read",
      fetch: Object.assign(async () => new Response("", { status: 503 }), {
        preconnect: () => {},
      }),
    });
    await busy({ url: "https://a.example/" });
    const down = createWebsiteReaderClient({
      endpoint: "http://reader.internal/read",
      fetch: Object.assign(
        async () => {
          throw new TypeError("fetch failed");
        },
        { preconnect: () => {} },
      ),
    });
    await down({ url: "https://a.example/" });
    await down({ url: "https://a.example/" });
    const result = await run("search_reader_service");
    expect(result.status).toBe("fail");
    expect(result.observed?.failuresInRow).toBe(3);
  });

  test("robots.txt files that can't be fetched warn, since their sites are refused", async () => {
    const policy = createRobotsPolicy({
      fetchResource: async () => {
        throw new WebReadError("timeout", "timed out");
      },
      userAgent: "TestReader/1.0",
    });
    for (const host of ["a", "b", "c", "d", "e"])
      expect(await policy.allows(`https://${host}.example/page`)).toBe(false);
    const result = await run("search_robots");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("5 of 5 robots.txt files");
  });

  test("a browser that isn't installed fails the renderer at once", async () => {
    const renderer = createPlaywrightWebRenderer({
      executablePath: "/nonexistent/chromium",
    });
    await expect(renderer.ready()).rejects.toThrow();
    const result = await run("search_renderer");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "The page browser failed: the browser isn't installed where it is looked for",
    );
  });

  test("checks can be left out and described differently", () => {
    const checks = createSearchHealthChecks({
      describe: { search_provider: { audience: "public", title: "Search" } },
      exclude: ["search_renderer"],
      group: "AI",
    });
    expect(checks.map((check) => check.name)).not.toContain("search_renderer");
    expect(
      checks.find((check) => check.name === "search_provider")?.describe,
    ).toMatchObject({ audience: "public", group: "AI", title: "Search" });
  });
});
