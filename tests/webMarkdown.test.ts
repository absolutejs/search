import { describe, expect, test } from "bun:test";
import { readWebpage, webpageMarkdown } from "../src/web";

const URL_ = "https://shop.example/guides/start";
const page = (body: string) =>
  webpageMarkdown(
    `<!doctype html><html><head><title>T</title></head><body>${body}</body></html>`,
    URL_,
  );
const LONG = "Real words about the thing this page is for. ".repeat(8).trim();

describe("a page's own content as Markdown", () => {
  test("menus, banners, footers and hidden parts are left out", () => {
    const text = page(
      `<header><a href="/">Shop</a></header><nav><a href="/a">Prices</a></nav><main><h1>Start</h1><p>${LONG}</p><p hidden>Secret</p><button>Buy</button></main><aside>Also read</aside><footer>© Shop</footer>`,
    );
    expect(text).toBe(`# Start\n\n${LONG}`);
  });

  test("a page that marks nothing keeps its body, and a banner with its only heading", () => {
    expect(
      page(
        `<header><nav>Menu</nav><h1>Hello</h1></header><div><p>One</p><p>Two</p></div><footer>End</footer>`,
      ),
    ).toBe("# Hello\n\nOne\n\nTwo");
  });

  test("an empty main beside the real content does not win", () => {
    expect(page(`<main><p>Hi</p></main><div><p>${LONG}</p></div>`)).toBe(
      `Hi\n\n${LONG}`,
    );
  });

  test("links and pictures have whole addresses, and unsafe ones only their words", () => {
    expect(
      page(
        `<p>See <a href="../prices#pro">the <b>prices</b></a>, <a href="javascript:alert(1)">this</a> or <a href="http://127.0.0.1/">that</a>. <img src="/cat.png" alt="A cat"><img src="/line.png" alt=""></p>`,
      ),
    ).toBe(
      "See [the **prices**](https://shop.example/prices#pro), this or that. ![A cat](https://shop.example/cat.png)",
    );
    expect(page(`<h2 id="x">Title <a href="#x">#</a></h2>`)).toBe("## Title");
    expect(
      page(`<h2><a href="#x">Title</a></h2><h2><a href="/b">Other</a></h2>`),
    ).toBe("## Title\n\n## [Other](https://shop.example/b)");
    expect(page(`<p><a href="/a">A</a><a href="/b">B</a></p>`)).toBe(
      "[A](https://shop.example/a) [B](https://shop.example/b)",
    );
  });

  test("a menu inside the content's own heading goes, and its words stay", () => {
    expect(
      page(
        `<main><header><h1>Octopus</h1><ul><li><a href="/af">Afrikaans</a></li><li><a href="/fr">Français</a></li></ul><p>By Ada</p></header><p>${LONG}</p></main>`,
      ),
    ).toBe(`# Octopus\n\nBy Ada\n\n${LONG}`);
  });

  test("lists nest, count from where they start, and hold paragraphs", () => {
    expect(
      page(
        `<ul><li>One<ul><li>Inner</li></ul></li><li><p>Two</p><p>More</p></li></ul><ol start="3"><li>Three</li><li>Four</li></ol>`,
      ),
    ).toBe("- One\n  - Inner\n- Two\n\n  More\n\n3. Three\n4. Four");
  });

  test("tables of data are tables, and tables for layout are not", () => {
    expect(
      page(
        `<table><tr><th>Plan</th><th>Price</th></tr><tr><td>Pro</td><td>$19 | month</td></tr></table>`,
      ),
    ).toBe("| Plan | Price |\n| --- | --- |\n| Pro | $19 \\| month |");
    expect(
      page(`<table><tr><td><p>Just</p><p>text</p></td></tr></table>`),
    ).toBe("Just\n\ntext");
  });

  test("code keeps its lines, its language and its own backticks", () => {
    expect(
      page(
        '<pre><code class="language-ts">const a = 1;\n\n  b();\n</code></pre><p>Run <code>bun dev</code></p>',
      ),
    ).toBe("```ts\nconst a = 1;\n\n  b();\n```\n\nRun `bun dev`");
    expect(page("<pre>```\nx\n```</pre>")).toBe("````\n```\nx\n```\n````");
  });

  test("quotes, breaks, and a card that is one link", () => {
    expect(
      page(
        `<blockquote><p>A</p><p>B</p></blockquote><p>One<br>Two</p><a href="/p"><div><h3>Mug</h3><p>Blue</p></div></a>`,
      ),
    ).toBe(
      "> A\n> \n> B\n\nOne\nTwo\n\n### [Mug](https://shop.example/p)\n\nBlue",
    );
  });

  test("a large and deeply nested page stays quick", () => {
    const began = performance.now();
    page(
      `${"<blockquote><ul><li>".repeat(300)}${LONG}${"</li></ul></blockquote>".repeat(300)}${`<p>${LONG}</p>`.repeat(5_000)}`,
    );
    expect(performance.now() - began).toBeLessThan(5_000);
  });
});

test("reading gives Markdown when asked, and a document its text", async () => {
  const body = `<html><body><nav>Menu</nav><main><h1>Start</h1><p>${LONG}</p></main></body></html>`;
  const answer = (type: string, text: string) => async (url: string) => ({
    body: new TextEncoder().encode(text),
    headers: { "content-type": type },
    status: 200,
    url,
  });
  const asked = await readWebpage({
    fetchResource: answer("text/html", body),
    markdown: true,
    url: URL_,
  });
  expect(asked.markdown).toBe(`# Start\n\n${LONG}`);
  expect(asked.text).toContain("Menu");
  const plain = await readWebpage({
    fetchResource: answer("text/plain", "a\nb"),
    markdown: true,
    url: URL_,
  });
  expect(plain.markdown).toBe("a\nb");
  const unasked = await readWebpage({
    fetchResource: answer("text/html", body),
    url: URL_,
  });
  expect("markdown" in unasked).toBe(false);
});
