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
