import { expect, test } from "bun:test";
import { extractWebEvidence } from "../src/web/evidence";
import { websiteHtmlText } from "../src/web/text";
import { parseHTML } from "../src/web/html";

test("the HTML reader is built in, so an app installs none of its parts", async () => {
  const manifest = await Bun.file(
    new URL("../package.json", import.meta.url),
  ).json();
  const installed = Object.keys(manifest.dependencies);
  for (const name of ["linkedom", "htmlparser2", "domutils"])
    expect(installed).not.toContain(name);
  const lock = await Bun.file(new URL("../bun.lock", import.meta.url)).text();
  expect(lock).not.toMatch(/"domutils@[0-3]\./u);
  expect(lock).not.toMatch(/"htmlparser2@(?:\d|1[01])\./u);
});

test("reads unclosed tags, entities and attributes without quotes", () => {
  const html =
    '<!doctype html><html><head><title>A &amp; B</title></head><body><ul><li>One<li>Two &eacute;</ul><p>Hours<br>9&ndash;5<script>hidden()</script><a href=/about title="About us">Go</a></body></html>';
  const { document } = parseHTML(html);
  expect(document.querySelector("title")?.textContent).toBe("A & B");
  expect(document.querySelectorAll("li")).toHaveLength(2);
  expect(websiteHtmlText(html)).toBe("One\nTwo é\nHours\n9–5Go");
  expect(extractWebEvidence(html, "https://example.com/").links).toEqual([
    { url: "https://example.com/about", label: "About us" },
  ]);
});
