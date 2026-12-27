import { parseHTML as parse } from "linkedom";

/** Parses HTML into a document without running any of it. The reader is built
 *  into this package with patched parts, because the released linkedom still
 *  installs htmlparser2 10 and domutils 3, which have high advisories. */
export const parseHTML = (html: string): { document: Document } => {
  const { document } = parse(html);

  return { document };
};
