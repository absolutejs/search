# @absolutejs/search

Provider-neutral web evidence with a Brave Web Search / LLM Context adapter.

```ts
import { createBraveSearch } from '@absolutejs/search/brave';
const search = createBraveSearch({ apiKey, observe: recordAttempt });
const result = await search.search({ query: 'company partnership program', mode: 'context', maxTokens: 4096 });
```

Successful empty results, partial evidence, provider outages, quota failures and cancellation remain distinct. Every network attempt carries billing disposition; unknown cost remains null. A 200 response remains fulfilled if its body cannot be parsed. The host owns retry/admission, prices, credentials and accounting. No hidden model calls or fallback providers.

Source excerpts are untrusted evidence. Publication and retrieval timestamps do not establish an event date. `sourceSupportsQuote` checks quotation presence, not entailment. `withSearchCache` requires an explicit scope, isolates provider/options/version, uses shorter empty-result retention, never caches failures, and optionally persists through a host store. Requests with caller-owned cancellation are not coalesced.

## Capabilities and agent setup

Providers may declare `capabilities` with supported modes, filters and content views. `SearchRequest.filters` carries domain/date/category constraints. `assertSearchCapabilities` and `withSearchCapabilities` reject unsupported constraints before provider work. Brave advertises web/context excerpts and freshness/country/language; unsupported domain/date/category filters are rejected, never silently ignored. Existing providers without metadata remain compatible with existing request fields, but must declare support before accepting the new filters.

The manifest exports a guarded `search_web` agent tool and a Brave configuration recipe using `BRAVE_SEARCH_API_KEY`. Bind the configured provider and host enforcer through the existing manifest AI/MCP bridges. Search spending and tenant authorization remain host-controlled. For complete research, extraction, monitoring and framework flows, compose with `@absolutejs/rag/research`.

## Reading the web

`@absolutejs/search/web` reads pages safely: every request goes through a
public-network transport (no private addresses, bounded redirects and sizes),
and pages that are only a JavaScript shell are re-read in a browser when you
supply one.

```ts
import {
  extractWebpage,
  mapWebsite,
  readWebpage,
  readWebsite,
} from "@absolutejs/search/web";
import { createPlaywrightWebRenderer } from "@absolutejs/search/web/playwright";
import { Type } from "@sinclair/typebox";

const render = createPlaywrightWebRenderer(); // optional; needs playwright-core

const page = await readWebpage({ url: "https://example.com", render });
const site = await readWebsite({ url: "https://example.com", maxPages: 8 });
const map = await mapWebsite({ url: "https://example.com" }); // sitemap, else home-page links
const facts = await extractWebpage({
  url: "https://example.com/about",
  schema: Type.Object({ founded: Type.Number(), headquarters: Type.String() }),
  extract: async ({ text, schema }) => askYourModel(text, schema), // you choose the model
});
```

- `readWebpage({ url, markdown: true })` also gives the page's own content as
  Markdown: headings, lists, links, tables and code, without its menus, banners
  and footers. `webpageMarkdown(html, url)` does the same for HTML you have.
- `readWebpage` reads HTML and plain text itself. For PDFs and other
  documents, pass `readDocument`; `@absolutejs/rag` passes its document
  loader, so its readers handle them out of the box. Requests for a `.pdf`
  path with a document reader allow up to 20,000,000 bytes for complete PDF
  responses. The reader checks the response type and PDF signature before
  parsing. Other pages retain the 5,000,000-byte limit.
- `extractWebpage` checks the model's answer against the schema and returns
  `schema_mismatch`, with what it received, when it does not fit.
- `mapWebsite` returns same-origin URLs only, follows sitemap indexes, and
  says when it cut the list short.
- `createPlaywrightWebRenderer({ chromiumSandbox: true })` runs Chromium with
  its own sandbox. Off by default, as in Playwright: inside a container it
  needs a seccomp profile that allows user namespaces.

### robots.txt

A reader that declares itself obeys the site's rules (RFC 9309). Give the
policy your user agent; it is sent with every request, and its first word is
the product token the site's rules are matched against.

```ts
import { createRobotsPolicy, readWebpage } from "@absolutejs/search/web";

const userAgent = "ExampleReader/1.0 (+https://example.com/bot)";
const robots = createRobotsPolicy({ userAgent });
const render = createPlaywrightWebRenderer({ userAgent });

const page = await readWebpage({ url: "https://example.com/a", render, robots });
// page.error?.code === "robots_disallowed" when the rules refuse it
```

- A refused page is never fetched or rendered, and neither is a page a
  redirect or the browser lands on when the rules refuse that one.
- No robots.txt (a 4xx) allows everything. A robots.txt that answers 5xx or
  can't be reached refuses the whole site until it can be read.
- Each site's rules are cached for up to a day (`cacheMs`, at most 24 hours).
- `readWebsite` follows only allowed links, and `mapWebsite` uses the
  sitemaps the rules name and leaves refused pages out.

## Health checks

`@absolutejs/search/health` gives `@absolutejs/health` eight described checks. All are for the team.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createSearchHealthChecks } from "@absolutejs/search/health";

const checker = createHealthChecker({ checks: createSearchHealthChecks() });
```

Nothing to wire: Brave searches, `withSearchCache`, `readWebpage` (and so `readWebsite`), the Playwright renderer, the reader service client and `createRobotsPolicy` record what happens. A website that is down or blocks readers is that site's problem, so these checks fail only when this app's own path does. Queries, URLs and hostnames are never kept.

| Check                   | Fails or warns when                                                                                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search_provider`       | Searches fail. A missing or refused key, or a used-up quota, fails at once; 3 in a row, or half of 5 or more, fails.                                                              |
| `search_quota`          | Warns when less than `quotaShare` (10%) of the plan's quota is left.                                                                                                              |
| `search_page_reads`     | Reads fail because of this app's DNS resolver, browser or reader service (3 in a row fails), or `sitesToJudge` (5) or more different sites, most of those read, can't be reached. |
| `search_renderer`       | The Playwright browser can't start (a missing browser fails at once) or closes under renders.                                                                                     |
| `search_reader_service` | The isolated reader service is busy, fails, or can't be reached.                                                                                                                  |
| `search_robots`         | Warns when half of 5 or more robots.txt fetches fail, since those sites' pages are refused.                                                                                       |
| `search_cache`          | Warns when the cache's store fails. Searches still work, each one paid.                                                                                                           |
| `search_hooks`          | Warns when `observe` throws.                                                                                                                                                      |

Options: `windowMs` (15 min), `failAfter` (3), `warnShare`, `quotaShare`, `sitesToJudge`, `graceMs` (2 min), `exclude`, `describe` and `group`. `@absolutejs/health` is an optional peer.

## Migrating to Search 0.6

Web redirects stay on the same origin by default. Configure exact HTTPS origins in trusted host code. Include every destination, even the original site when a chain returns there. Do not accept this setting from search results, crawled pages or model arguments.

```ts
const page = await readWebpage({
  url: "https://example.org/",
  allowedRedirectOrigins: ["https://www.example.org"],
});
```

### Reading the open web

A reader whose job is any page a person points it at can't list every site in advance. Pass `allowedRedirectOrigins: "public"` to `readWebpage`, `readWebsite`, `mapWebsite` or `createRobotsPolicy`. Redirects, page files and navigations may then go to any public HTTP or HTTPS address. Private, loopback and metadata addresses are still refused on every hop, and no redirect replays a write. Keep the exact list for agents that hold credentials or act on what they read, and never take this setting from page content or model arguments.

To drive a page yourself, guard the Playwright context the same way:

```ts
import { guardPublicBrowserContext } from "@absolutejs/search/web/playwright";

const context = await browser.newContext({ serviceWorkers: "block" });
const guard = await guardPublicBrowserContext(context, {
  maxBytes: 30_000_000,
  maxRequests: 200,
  maxResponseBytes: 8_000_000,
  signal,
});
const page = await context.newPage();
await guard.goto(page, url, { waitUntil: "domcontentloaded" });
```

Open pages with `guard.goto`. Do not hand a redirect back to Chromium from a route handler of your own: it follows the redirect itself, without asking the handler again.

The built-in HTTP reader uses Egress 0.4 to check each hop, drops caller headers on origin changes and refuses redirects that replay a write. The Playwright reader checks navigation, redirects and cross-origin resources. List required script and data origins explicitly. The same policy applies to site maps, captions and extracted pages. Configure robots policies and isolated reader clients separately.

For an isolated reader, configure the origins on the trusted client and enforce the policy again on the service. The service must intersect requests with its own allowlist. Client result checks cannot prevent network activity inside another process. Custom transports and renderers must authorize each request before sending, return the actual final URL and report redirect history. A blocked redirect is a policy decision. Do not fall back to an unrestricted reader.

The Chromium context runs offline. The host reader fulfills intercepted requests, so pages that rely on the browser online indicator may behave differently. A top-level HTTP redirect starts a fresh guarded navigation. A subresource can redirect within its own origin. Load approved cross-origin assets directly because the renderer refuses to serve another origin's redirected bytes at the original asset URL.
