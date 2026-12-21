import { expect, test } from "bun:test";
import { extractWebEvidence } from "../src/web/evidence";
import { readWebsite, readWebpage } from "../src/web";
const body =
  "Our services help advertisers measure campaign results and plan media investments. ".repeat(
    8,
  );
const response = (url: string, html: string, status = 200) => ({
  url,
  status,
  headers: { "content-type": "text/html" },
  body: new TextEncoder().encode(html),
});
test("semantic evidence preserves image/SVG labels, linked logos and caption URLs without downloading images", () => {
  const result = extractWebEvidence(
    `<section><h2>Clients</h2><a href='/clients/acme'> <img src='/acme.png' alt='Acme'></a><svg role='img'><title>Bravo</title></svg></section><video src='/film.mp4'><track kind='captions' src='/film.vtt' label='English'></video><a href='javascript:alert(1)'>bad</a><a href='http://127.0.0.1/admin'>private</a>`,
    "https://example.com/",
  );
  expect(result.images).toContainEqual({
    url: "https://example.com/acme.png",
    label: "Acme",
    context: "Clients",
  });
  expect(result.images.some((image) => image.label === "Bravo")).toBe(true);
  expect(result.links).toEqual([
    { url: "https://example.com/clients/acme", label: "Acme" },
  ]);
  expect(
    result.media.some(
      (media) => media.kind === "captions" && media.url.endsWith("film.vtt"),
    ),
  ).toBe(true);
});
test("website research follows customer/service links, cites each page, reads captions and reports bounded coverage", async () => {
  const visited: string[] = [];
  const result = await readWebsite({
    url: "https://example.com/",
    maxPages: 3,
    fetchResource: async (url) => {
      visited.push(url);
      if (url.endsWith(".vtt"))
        return {
          ...response(
            url,
            "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nWe serve Acme.",
          ),
          headers: { "content-type": "text/vtt" },
        };
      return response(
        url,
        `<main>${body}${url.endsWith("/clients") ? "Acme case study" : ""}</main><a href='/clients'>Clients</a><a href='/services'>Services</a><a href='/about'>About</a><a href='https://other.example/clients'>Offsite</a><video><track src='/film.vtt'></video>`,
      );
    },
  });
  expect(visited.slice(0, 3)).toEqual([
    "https://example.com/",
    "https://example.com/clients",
    "https://example.com/services",
  ]);
  expect(result.text).toContain("SOURCE: https://example.com/clients");
  expect(result.text).toContain("Acme case study");
  expect(result.captionEvidence[0]?.text).toBe("We serve Acme.");
  expect(result.coverage.remainingRelevantLinks).toContain(
    "https://example.com/about",
  );
  expect(result.coverage.exhaustive).toBe(false);
  expect(visited).not.toContain("https://other.example/clients");
});
test("large navigation does not hide an empty JavaScript app and redirect types remain factual", async () => {
  const result = await readWebpage({
    url: "https://old.example/",
    allowedRedirectOrigins: ["https://example.com"],
    fetchResource: async (url) => ({
      ...response(
        "https://example.com/",
        `<nav>${body}</nav><main>Loading...</main><script src='/app.js'></script>`,
      ),
      redirects: [
        { from: url, to: "https://example.com/", kind: "http", status: 302 },
      ],
    }),
    render: async () => ({
      html: `<main>${body}</main>`,
      text: body,
      url: "https://example.com/company",
      status: 200,
      redirects: [
        {
          from: "https://example.com/",
          to: "https://example.com/company",
          kind: "client",
        },
      ],
    }),
  });
  expect(result.method).toBe("browser");
  expect(result.redirects.map((hop) => hop.kind)).toEqual(["http", "client"]);
  expect(result.redirects[1]?.status).toBeUndefined();
});
test("a blocked required follow-up stays partial rather than appearing complete", async () => {
  const result = await readWebsite({
    url: "https://example.com/",
    fetchResource: async (url) =>
      response(
        url,
        `<main>${body}</main><a href='/clients'>Clients</a>`,
        url.endsWith("/clients") ? 404 : 200,
      ),
  });
  expect(result.status).toBe("partial");
  expect(result.pages[1]?.error?.code).toBe("http_error");
  expect(result.text).not.toContain("SOURCE: https://example.com/clients");
});

test("default research reaches service details despite a large case-study archive", async () => {
  const visited: string[] = [];
  const read = (maxPages?: number) =>
    readWebsite({
      url: "https://example.com/",
      maxPages,
      fetchResource: async (url) => {
        visited.push(url);
        const navigation =
          "<a href='/case-studies'>Customers</a><a href='/what-we-do'>Services</a><a href='/company-info'>About</a>";
        const detail = url.endsWith("/what-we-do")
          ? "<a href='/what-we-do/media-solutions'>Media solutions</a><a href='/what-we-do/open-intelligence'>Open Intelligence</a>"
          : "";
        const cases = url.endsWith("/case-studies")
          ? Array.from(
              { length: 20 },
              (_, index) =>
                `<a href='/case-studies/client-${index}'>Client ${index}</a>`,
            ).join("")
          : "";
        return response(
          url,
          `<main>${body}Evidence for ${url}</main>${navigation}${detail}${cases}`,
        );
      },
    });
  const result = await read();
  expect(result.coverage.pagesRead).toBe(8);
  for (const path of ["media-solutions", "open-intelligence"]) {
    expect(visited).toContain(`https://example.com/what-we-do/${path}`);
    expect(result.text).toContain(
      `SOURCE: https://example.com/what-we-do/${path}`,
    );
  }
  expect(result.coverage.stopReason).toBe("page_limit");
  expect(result.coverage.incompleteReads).toEqual([]);
  expect(result.coverage.remainingRelevantLinks.length).toBeGreaterThan(0);
  visited.length = 0;
  const single = await read(1);
  expect(visited).toEqual(["https://example.com/"]);
  expect(single.coverage.pagesRead).toBe(1);
});

test("citation list and inline links identify only retrieved readable pages", async () => {
  const result = await readWebsite({
    url: "https://example.com/",
    fetchResource: async (url) =>
      response(
        url,
        `<title>Media [Company]</title><main>${body}</main><a href='/services'>Services</a><a href='/clients'>Clients</a><a href='/news'>Unread news</a>`,
        url.endsWith("/clients") ? 404 : 200,
      ),
  });
  expect(result.sources.map((source) => source.url)).toEqual([
    "https://example.com/",
    "https://example.com/services",
  ]);
  expect(result.sources[0]?.citation).toBe(
    "[Media \\[Company\\]](<https://example.com/>)",
  );
  for (const source of result.sources)
    expect(result.text).toContain(`CITATION: ${source.citation}`);
  expect(result.sources.some((source) => source.url.endsWith("/news"))).toBe(
    false,
  );
});

test("documents bind evidence to compact citations within the total text budget", async () => {
  const result = await readWebsite({
    url: "https://example.com/",
    maxChars: 1000,
    fetchResource: async (url) =>
      response(url, `<main>${body}</main><a href='/services'>Services</a>`),
  });
  expect(result.kind).toBe("website_evidence");
  expect(
    result.documents.reduce(
      (total, document) => total + document.text.length,
      0,
    ),
  ).toBeLessThanOrEqual(1000);
  for (const document of result.documents) {
    const source = result.sources.find((item) => item.id === document.sourceId);
    expect(source).toBeDefined();
    expect(source?.inlineCitation).toContain(source?.url ?? "missing");
  }
  expect(result.documents.at(-1)?.truncated).toBe(true);
});
