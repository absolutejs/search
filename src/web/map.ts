import { checkWebResult } from "./transport";
import { readWebpage, type ReadWebpageOptions } from "./index";
import type { WebRobotsPolicy } from "./robots";
import { fetchPublicWebResource, type WebRedirectOrigins } from "./transport";

export type MapWebsiteOptions = {
  url: string;
  /** Most page URLs to return. Defaults to 500, at most 5000. */
  maxUrls?: number;
  signal?: AbortSignal;
  allowedRedirectOrigins?: WebRedirectOrigins;
  fetchResource?: typeof fetchPublicWebResource;
  /** Used only for the home-page fallback when a site has no sitemap. */
  render?: ReadWebpageOptions["render"];
  /** Obey the site's robots.txt: its sitemaps are the ones it names, and
   *  pages its rules refuse are left out of the map. */
  robots?: WebRobotsPolicy;
};
export type MapWebsiteResult = {
  url: string;
  urls: string[];
  source: "sitemap" | "links";
  sitemaps: string[];
  truncated: boolean;
};

const MAX_SITEMAPS = 20;
const locs = (xml: string) =>
  [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/giu)].map((match) =>
    (match[1] ?? "")
      .replace(/&amp;/gu, "&")
      .replace(/&lt;/gu, "<")
      .replace(/&gt;/gu, ">")
      .replace(/&quot;/gu, '"')
      .replace(/&apos;/gu, "'"),
  );
const sameOrigin = (origin: string, candidate: string) => {
  try {
    const url = new URL(candidate);
    url.hash = "";
    return url.origin === origin ? url.toString() : null;
  } catch {
    return null;
  }
};

/** List a site's pages: from its sitemaps (named in robots.txt, or the
 * conventional /sitemap.xml), else from the links on its home page. Only
 * same-origin URLs are returned, and every fetch goes through the public-web
 * transport. */
export const mapWebsite = async (
  options: MapWebsiteOptions,
): Promise<MapWebsiteResult> => {
  const fetchResource = options.fetchResource ?? fetchPublicWebResource;
  const signal = options.signal ?? AbortSignal.timeout(45000);
  const maxUrls = Math.max(1, Math.min(options.maxUrls ?? 500, 5000));
  const { origin } = new URL(options.url);
  const text = async (url: string) => {
    try {
      const response = await fetchResource(url, {
        allowedRedirectOrigins: options.allowedRedirectOrigins,
        signal,
        ...(options.robots
          ? { headers: { "user-agent": options.robots.userAgent } }
          : {}),
      });
      checkWebResult(url, response, options.allowedRedirectOrigins);
      return response.status >= 200 && response.status < 300
        ? new TextDecoder().decode(response.body)
        : null;
    } catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
  };
  const named = options.robots
    ? await options.robots.sitemaps(options.url, signal)
    : [
        ...((await text(`${origin}/robots.txt`)) ?? "").matchAll(
          /^\s*sitemap\s*:\s*(\S+)/gimu,
        ),
      ].map((match) => match[1] ?? "");
  const allowed = async (url: string) =>
    !options.robots || (await options.robots.allows(url, signal));
  const queue = named.flatMap((entry) => sameOrigin(origin, entry) ?? []);
  if (queue.length === 0) queue.push(`${origin}/sitemap.xml`);
  const sitemaps: string[] = [];
  const urls = new Set<string>();
  let truncated = false;
  while (queue.length > 0 && sitemaps.length < MAX_SITEMAPS) {
    const sitemap = queue.shift()!;
    if (sitemaps.includes(sitemap)) continue;
    if (!(await allowed(sitemap))) continue;
    const xml = await text(sitemap);
    if (!xml || !/<(?:urlset|sitemapindex)\b/iu.test(xml)) continue;
    sitemaps.push(sitemap);
    const entries = locs(xml).flatMap((loc) => sameOrigin(origin, loc) ?? []);
    if (/<sitemapindex\b/iu.test(xml)) {
      queue.push(...entries);
      continue;
    }
    for (const entry of entries) {
      if (!(await allowed(entry))) continue;
      if (urls.size >= maxUrls) {
        truncated = true;
        break;
      }
      urls.add(entry);
    }
  }
  if (queue.length > 0) truncated = true;
  if (urls.size > 0)
    return {
      sitemaps,
      source: "sitemap",
      truncated,
      url: options.url,
      urls: [...urls],
    };
  const home = await readWebpage({
    allowedRedirectOrigins: options.allowedRedirectOrigins,
    fetchResource,
    render: options.render,
    robots: options.robots,
    signal,
    url: options.url,
  });
  const linked = [
    ...(home.status === "error" ? [] : [home.finalUrl]),
    ...home.evidence.links.map((link) => link.url),
  ].flatMap((link) => sameOrigin(origin, link) ?? []);
  const unique: string[] = [];
  for (const link of new Set(linked))
    if (await allowed(link)) unique.push(link);
  return {
    sitemaps,
    source: "links",
    truncated: unique.length > maxUrls,
    url: options.url,
    urls: unique.slice(0, maxUrls),
  };
};
