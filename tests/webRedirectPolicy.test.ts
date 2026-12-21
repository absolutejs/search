import { expect, test } from "bun:test";
import { readWebpage } from "../src/web";
import { webRedirectGuard } from "../src/web/transport";
import { createPlaywrightWebRenderer } from "../src/web/playwright";
const source = "https://source.example/",
  target = "https://cdn.example";
const html =
  "<body>" +
  "A readable article about responsible public website reading. ".repeat(10) +
  "</body>";
const result = (url: string, content = html) => ({
  url,
  status: 200,
  headers: { "content-type": "text/html" },
  body: new TextEncoder().encode(content),
});
test("shared redirect policy denies unapproved destinations, downgrades and writes", () => {
  const guard = webRedirectGuard([target]);
  expect(guard(source, "/local").crossed).toBeFalse();
  expect(guard(source, target).crossed).toBeTrue();
  for (const url of [
    "http://cdn.example",
    "https://other.example",
    "https://cdn.example:4433",
    "https://name@cdn.example",
  ])
    expect(() => guard(source, url)).toThrow();
  expect(() => guard(source, target, "POST", 307)).toThrow();
  expect(() => guard(source, "/same", "POST", 308)).toThrow();
  expect(guard(source, "/same", "POST", 303).method).toBe("GET");
  expect(() => webRedirectGuard([target + "/"])).toThrow();
});
test("custom reads cannot silently change origin or hide an intermediate destination", async () => {
  const blocked = await readWebpage({
    url: source,
    fetchResource: async () => result(target),
  });
  expect(blocked.error?.code).toBe("blocked_url");
  expect(blocked.text).toBe("");
  const ok = await readWebpage({
    url: source,
    allowedRedirectOrigins: [target],
    fetchResource: async () => result(target),
  });
  expect(ok.status).toBe("ok");
  const hidden = await readWebpage({
    url: source,
    fetchResource: async () => ({
      ...result(source),
      redirects: [{ from: source, to: target, kind: "http" }],
    }),
  });
  expect(hidden.error?.code).toBe("blocked_url");
});
test("custom rendering cannot override origin approval", async () => {
  const response = await readWebpage({
    url: source,
    mode: "browser",
    fetchResource: async () => result(source, ""),
    render: async () => ({ html, status: 200, url: target }),
  });
  expect(response.error?.code).toBe("blocked_url");
  expect(response.text).toBe("");
});
test("Chromium blocks unapproved HTTP redirects before sending a second request", async () => {
  const calls: string[] = [];
  const browser = createPlaywrightWebRenderer({
    fetchResource: async (url) => {
      calls.push(url);
      return { ...result(url), status: 302, headers: { location: target } };
    },
  });
  try {
    await expect(
      browser.render(source, { signal: AbortSignal.timeout(8000) }),
    ).rejects.toMatchObject({ code: "blocked_url" });
    expect(calls).toEqual([source]);
  } finally {
    await browser.close();
  }
}, 15000);
test("a remote reader cannot expand the host allowlist or trigger fallback on a denied result", async () => {
  const { createWebsiteReaderClient } = await import("../src/web/remote");
  let fallback = false;
  const read = createWebsiteReaderClient({
    endpoint: "https://reader.example/",
    fetch: (async () =>
      Response.json({
        status: "ok",
        text: "content",
        sources: [{ url: target }],
      })) as typeof fetch,
    fallback: async () => {
      fallback = true;
      return { status: "ok", text: "unexpected" };
    },
  });
  await expect(read({ url: source })).rejects.toMatchObject({
    code: "blocked_url",
  });
  expect(fallback).toBeFalse();
});
test("Chromium can follow an explicitly approved origin through the controlled reader", async () => {
  const seen: string[] = [];
  const browser = createPlaywrightWebRenderer({
    fetchResource: async (url) => {
      seen.push(url);
      if (url === source)
        return {
          ...result(url),
          status: 302,
          headers: { location: target + "/landing" },
        };
      return result(url);
    },
  });
  try {
    const response = await browser.render(source, {
      signal: AbortSignal.timeout(9000),
      allowedRedirectOrigins: [target],
    });
    expect(response.url).toBe(target + "/landing");
    expect(seen).toContain(target + "/landing");
  } finally {
    await browser.close();
  }
}, 15000);
test("client-side navigation to an unapproved origin cannot contact the target", async () => {
  const seen: string[] = [];
  const browser = createPlaywrightWebRenderer({
    fetchResource: async (url) => {
      seen.push(url);
      return result(
        url,
        html +
          '<script>location.replace("https://other.example/private")</script>',
      );
    },
  });
  try {
    await expect(
      browser.render(source, { signal: AbortSignal.timeout(12000) }),
    ).rejects.toMatchObject({ code: "blocked_url" });
    expect(
      seen.every((url) => new URL(url).origin === new URL(source).origin),
    ).toBeTrue();
  } finally {
    await browser.close();
  }
}, 16000);
