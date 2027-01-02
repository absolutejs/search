import { publicHref } from "./evidence";
import { parseHTML } from "./html";

const ELEMENT = 1;
const TEXT = 3;
/** Past this, lists and quotes stop indenting: a page nested without end must
 *  not multiply the work for every level. */
const MAX_INDENTS = 12;
const ENOUGH_TEXT = 200;
const BLOCKS = new Set(
  "ADDRESS ARTICLE ASIDE BLOCKQUOTE BODY DD DETAILS DIV DL DT FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR HTML LI MAIN NAV OL P PRE SECTION SUMMARY TABLE TBODY TD TFOOT TH THEAD TR UL".split(
    " ",
  ),
);
const NEVER_CONTENT =
  "script,style,template,noscript,svg,iframe,object,button,input,select,textarea,dialog,nav,[hidden],[aria-hidden=true],[role=navigation],[role=banner],[role=contentinfo],[role=search],[role=dialog],[role=alertdialog]";
const AROUND_CONTENT = "header,footer,aside,[role=complementary]";
const HEADING = /^H([1-6])$/u;
const MARKS = new Map([
  ["B", "**"],
  ["DEL", "~~"],
  ["EM", "*"],
  ["I", "*"],
  ["S", "~~"],
  ["STRONG", "**"],
]);

const spaced = (text: string) => text.replace(/\s+/gu, " ");
const isElement = (node: Node): node is Element => node.nodeType === ELEMENT;
const sizeOf = (element: Element | null | undefined) =>
  spaced(element?.textContent ?? "").trim().length;

/** Everything a visitor would not call the page itself goes. A page's top
 *  banner stays when it holds the page's only main heading. */
const removeSurroundings = (document: Document) => {
  document
    .querySelectorAll(NEVER_CONTENT)
    .forEach((element) => element.remove());
  // A list of nothing but links in a heading area is a menu, wherever it is.
  document.querySelectorAll("header ul,header ol").forEach((list) => {
    const links = Array.from(list.querySelectorAll("a"));
    const words = links.reduce((total, link) => total + sizeOf(link), 0);
    if (links.length > 1 && words >= sizeOf(list) * 0.8) list.remove();
  });
  const headings = document.querySelectorAll("h1").length;
  document.querySelectorAll(AROUND_CONTENT).forEach((element) => {
    if (element.closest("main,[role=main],article")) return;
    if (
      element.nodeName === "HEADER" &&
      headings > 0 &&
      element.querySelectorAll("h1").length === headings
    )
      return;
    element.remove();
  });
};

/** The part of a page that is its content: what it marks as such, as long as
 *  that is not an empty box beside the real thing. */
const contentOf = (document: Document) => {
  const body = document.body ?? document.documentElement;
  const mains = document.querySelectorAll("main,[role=main]");
  const articles = document.querySelectorAll("article");
  const marked =
    mains.length === 1
      ? mains[0]
      : articles.length === 1
        ? articles[0]
        : undefined;
  if (!marked) return body;
  const size = sizeOf(marked);
  return size >= ENOUGH_TEXT || size * 2 >= sizeOf(body) ? marked : body;
};

/** Which elements hold a block somewhere inside, worked out once. */
const findBlockHolders = (root: Element) => {
  const holders = new Set<Node>();
  const visit = (node: Node): boolean => {
    let holds = false;
    node.childNodes.forEach((child) => {
      if (isElement(child)) holds = visit(child) || holds;
    });
    if (holds) holders.add(node);
    return holds || BLOCKS.has(node.nodeName);
  };
  visit(root);
  return holders;
};

const wrapped = (text: string, mark: string) => {
  const inside = text.trim();
  if (!inside || inside.includes(mark)) return text;
  const before = /^\s/u.test(text) ? " " : "";
  const after = /\s$/u.test(text) ? " " : "";
  return `${before}${mark}${inside}${mark}${after}`;
};
const fenceFor = (text: string, least: number) =>
  "`".repeat(
    Math.max(
      least,
      ...Array.from(text.matchAll(/`+/gu), ([run]) => run.length + 1),
    ),
  );
const linked = (label: string, href: string | null) => {
  const text = label.trim();
  // "#" and "¶" are the links headings carry to themselves.
  if (!text || /^[#¶§]$/u.test(text)) return "";
  return href && !text.includes("](")
    ? `[${text.replace(/[[\]]/gu, "\\$&")}](${href})`
    : text;
};

const preformatted = (element: Element) => {
  element.querySelectorAll("br").forEach((line) => line.replaceWith("\n"));
  const text = (element.textContent ?? "")
    .replace(/\r\n?/gu, "\n")
    .replace(/^\n+|\s+$/gu, "");
  if (!text) return [];
  const classes = `${element.getAttribute("class") ?? ""} ${element.querySelector("code")?.getAttribute("class") ?? ""}`;
  const language = /(?:^|\s)lang(?:uage)?-([\w+#.-]+)/u.exec(classes)?.[1];
  const fence = fenceFor(text, 3);
  return [`${fence}${language ?? ""}\n${text}\n${fence}`];
};

/** A page's own content as Markdown: headings, lists, links, tables and code,
 *  without its menus, banners and footers. */
export const webpageMarkdown = (html: string, url: string): string => {
  const { document } = parseHTML(html);
  if (!document.documentElement) return "";
  const base =
    publicHref(
      document.querySelector("base[href]")?.getAttribute("href") ?? null,
      url,
    ) ?? url;
  removeSurroundings(document);
  const root = contentOf(document);
  const holders = findBlockHolders(root);

  // Links side by side are set apart by styling; here they need a space.
  const inlineAll = (node: Node) =>
    Array.from(node.childNodes, (child) => inline(child)).join("");
  const apart = (text: string) => text.replaceAll(")[", ") [");
  const here = url.split("#", 1)[0];
  const withoutSelf = (text: string) => {
    const [, label, href] = /^\[(.*)\]\(([^()\s]*)\)$/u.exec(text) ?? [];
    return label !== undefined && href?.split("#", 1)[0] === here
      ? label
      : text;
  };
  const inline = (node: Node): string => {
    if (node.nodeType === TEXT) return spaced(node.textContent ?? "");
    if (!isElement(node)) return "";
    const name = node.nodeName;
    if (name === "BR") return "\n";
    if (name === "IMG") {
      const label = spaced(node.getAttribute("alt") ?? "").trim();
      const source = publicHref(
        node.getAttribute("src") || node.getAttribute("data-src"),
        base,
      );
      return label && source
        ? `![${label.replace(/[[\]]/gu, "\\$&")}](${source})`
        : "";
    }
    if (name === "CODE" || name === "KBD" || name === "SAMP") {
      const text = spaced(node.textContent ?? "").trim();
      const fence = fenceFor(text, 1);
      return text ? wrapped(text, fence) : "";
    }
    const text = inlineAll(node);
    if (name === "A") {
      // A linked picture keeps both addresses; its label is the picture.
      const href = publicHref(node.getAttribute("href"), base);
      const only = text.trim();
      if (href && /^!\[[^\n]*\]\([^()\s]*\)$/u.test(only))
        return `[${only}](${href})`;
      const label = linked(spaced(text), href);
      return label && /^\s/u.test(text) ? ` ${label}` : label;
    }
    const mark = MARKS.get(name);
    if (mark) return wrapped(text, mark);
    return BLOCKS.has(name) ? ` ${text} ` : text;
  };
  const tidy = (text: string) =>
    text
      .split("\n")
      .map((line) => line.replace(/[^\S\n]+/gu, " ").trim())
      .filter(Boolean)
      .join("\n");
  const oneLine = (node: Node) => apart(spaced(inlineAll(node)).trim());

  const table = (element: Element, indents: number) => {
    const rows = Array.from(element.querySelectorAll("tr"), (row) =>
      Array.from(row.children).filter(({ nodeName }) =>
        /^T[DH]$/u.test(nodeName),
      ),
    ).filter((row) => row.length > 0);
    const columns = rows.reduce((most, row) => Math.max(most, row.length), 0);
    // Tables that only place things on the page read as what they hold.
    if (rows.length < 2 || columns < 2 || element.querySelector("table"))
      return blocksIn(element, indents);
    const cells = rows.map((row) =>
      row.map((cell) => oneLine(cell).replaceAll("|", "\\|")),
    );
    const head = [...(cells[0] ?? [])];
    while (head.length < columns) head.push("");
    const line = (row: string[]) => `| ${row.join(" | ")} |`;
    const caption = element.querySelector("caption");
    const title = caption ? oneLine(caption) : "";
    return [
      ...(title ? [title] : []),
      [
        line(head),
        line(head.map(() => "---")),
        ...cells.slice(1).map(line),
      ].join("\n"),
    ];
  };
  const list = (element: Element, indents: number) => {
    let position = Number(element.getAttribute("start") ?? 1) || 1;
    const items = Array.from(element.children).flatMap((item) => {
      const parts = blocksIn(item, indents + 1);
      if (parts.length === 0) return [];
      const marker = element.nodeName === "OL" ? `${position}. ` : "- ";
      position += 1;
      const isTight = parts
        .slice(1)
        .every((part) => /^(?:- |\d+\. )/u.test(part));
      const text = parts.join(isTight ? "\n" : "\n\n");
      return [
        indents < MAX_INDENTS
          ? marker +
            text.replace(/\n(?=[^\n])/gu, `\n${" ".repeat(marker.length)}`)
          : marker + text,
      ];
    });
    return items.length > 0 ? [items.join("\n")] : [];
  };
  /** A card that is one big link keeps the link on its first line. */
  const card = (element: Element, indents: number) => {
    const [first, ...rest] = blocksIn(element, indents);
    if (first === undefined) return [];
    const [, marks = "", label = ""] =
      /^(#{1,6} )?([^\n]*)$/u.exec(first) ?? [];
    const link = label
      ? linked(label, publicHref(element.getAttribute("href"), base))
      : "";
    return [link ? marks + link : first, ...rest];
  };
  const block = (element: Element, indents: number): string[] => {
    const name = element.nodeName;
    const level = HEADING.exec(name)?.[1];
    if (level) {
      const text = withoutSelf(oneLine(element));
      return text ? [`${"#".repeat(Number(level))} ${text}`] : [];
    }
    if (name === "HR") return ["---"];
    if (name === "PRE") return preformatted(element);
    if (name === "TABLE") return table(element, indents);
    if (name === "UL" || name === "OL") return list(element, indents);
    if (name === "A") return card(element, indents);
    if (name === "BLOCKQUOTE") {
      const text = blocksIn(element, indents + 1).join("\n\n");
      if (!text) return [];
      return [indents < MAX_INDENTS ? text.replace(/^/gmu, "> ") : text];
    }
    return blocksIn(element, indents);
  };
  const blocksIn = (element: Node, indents: number): string[] => {
    const found: string[] = [];
    let run: string[] = [];
    const flush = () => {
      const text = apart(tidy(run.join("")));
      if (text) found.push(text);
      run = [];
    };
    element.childNodes.forEach((child) => {
      const isBlock =
        isElement(child) && (BLOCKS.has(child.nodeName) || holders.has(child));
      if (!isBlock) {
        run.push(inline(child));
        return;
      }
      flush();
      for (const text of block(child, indents)) found.push(text);
    });
    flush();
    return found;
  };

  return blocksIn(root, 0).join("\n\n");
};
