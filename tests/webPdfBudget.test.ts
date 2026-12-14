import { expect, test } from "bun:test";
import { readWebpage } from "../src/web";
const url = "https://example.com/deck.PDF?download=1";
const body = new Uint8Array(11_418_454);
body.set(new TextEncoder().encode("%PDF-1.7"));
const pdf = {
  url,
  headers: { "content-type": "application/pdf" },
  status: 200,
  body,
};
test("large genuine PDF reaches the loader once with complete bytes and bounded preview", async () => {
  let parsed = 0;
  const result = await readWebpage({
    url,
    mode: "browser",
    maxChars: 1000,
    fetchResource: async (_, options) => {
      expect(options?.maxBytes).toBe(20_000_000);
      return pdf;
    },
    readDocument: async (input) => {
      parsed++;
      expect(input.body).toBe(body);
      return { text: "Document".repeat(500) };
    },
    render: async () => {
      throw Error("Never render PDFs");
    },
  });
  expect(result.status).toBe("ok");
  expect(result.text.length).toBe(1000);
  expect(result.fullText?.length).toBe(4000);
  expect(parsed).toBe(1);
});
test("large disguised, partial, oversized, and ordinary responses cannot reach parsers or browser", async () => {
  let calls = 0;
  for (const [response, target, limit] of [
    [{ ...pdf, headers: { "content-type": "text/html" } }, url, 5_000_000],
    [{ ...pdf, body: new Uint8Array(body.length) }, url, 5_000_000],
    [{ ...pdf, status: 206 }, url, 5_000_000],
    [pdf, "https://example.com/?file=.pdf", 5_000_000],
    [
      {
        ...pdf,
        body: Object.assign(new Uint8Array(20_000_001), {
          0: 37,
          1: 80,
          2: 68,
          3: 70,
          4: 45,
        }),
      },
      url,
      20_000_000,
    ],
  ] as const) {
    const result = await readWebpage({
      url: target,
      fetchResource: async () => response,
      readDocument: async () => {
        calls++;
        return { text: "invalid" };
      },
      render: async () => {
        calls++;
        throw Error("unsafe fallback");
      },
    });
    expect(result.error?.code).toBe("response_body_too_large");
    expect(result.failure?.limitBytes).toBe(limit);
  }
  expect(calls).toBe(0);
});
test("no reader means no expanded transport budget", async () => {
  const result = await readWebpage({
    url,
    fetchResource: async (_, options) => {
      expect(options?.maxBytes).toBe(5_000_000);
      return pdf;
    },
  });
  expect(result.error?.code).toBe("response_body_too_large");
});
