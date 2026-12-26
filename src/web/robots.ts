import { recordSearchFailure, recordSearchSuccess } from "../healthLog";
import { checkWebResult } from "./transport";
import { fetchPublicWebResource, type WebRedirectOrigins } from "./transport";

/*
 * robots.txt, as RFC 9309 defines it. A reader that declares itself obeys the
 * site's rules for its product token, or the "*" group when none names it:
 * the longest matching rule decides, and an Allow wins a tie. A site with no
 * robots.txt (any 4xx) may be read; one whose robots.txt answers 5xx or
 * cannot be reached is not read at all until it can be (RFC 9309 §2.3.1.4).
 */

type Rule = { allow: boolean; pattern: string };
export type RobotsRules = { rules: Rule[]; sitemaps: string[] };

/** Bytes of robots.txt read; RFC 9309 requires at least 500 KiB. */
const MAX_ROBOTS_BYTES = 512_000;
/** RFC 9309 asks crawlers not to cache robots.txt for more than a day. */
const MAX_CACHE_MS = 86_400_000;

/** The product token a user agent string declares ("AbsoluteJSReader/1.0
 *  (+https://…)" declares "absolutejsreader"). */
export const robotsProductToken = (userAgent: string) =>
  (/^[A-Za-z_-]+/u.exec(userAgent.trim())?.[0] ?? "").toLowerCase();

/** The rules in a robots.txt that apply to one product token. */
export const parseRobots = (
  text: string,
  productToken: string,
): RobotsRules => {
  const token = productToken.toLowerCase();
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  const sitemaps: string[] = [];
  let current: { agents: string[]; rules: Rule[] } | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r\n|\r|\n/u)) {
    const line = raw.replace(/#.*$/u, "").trim();
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/u.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const value = match[2]!.trim();
    if (key === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (key === "user-agent") {
      if (!lastWasAgent || !current) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current || (key !== "allow" && key !== "disallow")) continue;
    // An empty Disallow allows everything: it is no rule at all.
    if (value) current.rules.push({ allow: key === "allow", pattern: value });
  }
  const named = groups.filter((group) => token && group.agents.includes(token));
  const chosen =
    named.length > 0
      ? named
      : groups.filter((group) => group.agents.includes("*"));

  return { rules: chosen.flatMap((group) => group.rules), sitemaps };
};

const escape = (value: string) => value.replace(/[.+?^{}()|[\]\\]/gu, "\\$&");
/** Percent-encoding normalized, so /a%2db and /a-b compare equal. */
const normalize = (value: string) => {
  try {
    return encodeURI(decodeURI(value));
  } catch {
    return value;
  }
};
const matches = (pattern: string, path: string) => {
  const anchored = pattern.endsWith("$");
  const body = normalize(anchored ? pattern.slice(0, -1) : pattern);
  const expression = body.split("*").map(escape).join(".*");

  return new RegExp(`^${expression}${anchored ? "$" : ""}`, "u").test(path);
};

/** Whether the rules let this URL be read. */
export const robotsAllows = (rules: RobotsRules, url: string) => {
  const target = new URL(url);
  const path = normalize(`${target.pathname}${target.search}`);
  if (path === "/robots.txt") return true;
  let best: Rule | null = null;
  for (const rule of rules.rules) {
    if (!matches(rule.pattern, path)) continue;
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow)
    )
      best = rule;
  }

  return best?.allow ?? true;
};

export type WebRobotsPolicy = {
  /** Whether the site's robots.txt lets this reader read the URL. */
  allows: (url: string, signal?: AbortSignal) => Promise<boolean>;
  /** The sitemaps the site's robots.txt names. */
  sitemaps: (url: string, signal?: AbortSignal) => Promise<string[]>;
  /** The user agent the reader declares, sent with every request. */
  userAgent: string;
};

const ALLOW_ALL: RobotsRules = { rules: [], sitemaps: [] };
const DISALLOW_ALL: RobotsRules = {
  rules: [{ allow: false, pattern: "/" }],
  sitemaps: [],
};

/** A robots.txt policy for one declared reader, caching each site's rules. */
export const createRobotsPolicy = (options: {
  userAgent: string;
  cacheMs?: number;
  allowedRedirectOrigins?: WebRedirectOrigins;
  fetchResource?: typeof fetchPublicWebResource;
  now?: () => number;
}): WebRobotsPolicy => {
  const fetchResource = options.fetchResource ?? fetchPublicWebResource;
  const now = options.now ?? Date.now;
  const cacheMs = Math.min(options.cacheMs ?? MAX_CACHE_MS, MAX_CACHE_MS);
  const token = robotsProductToken(options.userAgent);
  const cache = new Map<
    string,
    { expires: number; rules: Promise<RobotsRules> }
  >();
  const load = async (origin: string, signal?: AbortSignal) => {
    try {
      const response = await fetchResource(`${origin}/robots.txt`, {
        allowedRedirectOrigins: options.allowedRedirectOrigins,
        headers: { "user-agent": options.userAgent },
        maxBytes: MAX_ROBOTS_BYTES,
        signal: signal ?? AbortSignal.timeout(15_000),
      });
      checkWebResult(
        `${origin}/robots.txt`,
        response,
        options.allowedRedirectOrigins,
      );
      recordSearchSuccess("robots", "fetch");
      if (response.status >= 200 && response.status < 300)
        return parseRobots(new TextDecoder().decode(response.body), token);
      if (response.status >= 400 && response.status < 500) return ALLOW_ALL;

      return DISALLOW_ALL;
    } catch (error) {
      if (signal?.aborted) throw error;
      // Every page of the site is refused until the rules can be fetched.
      recordSearchFailure("robots", "fetch", error);

      return DISALLOW_ALL;
    }
  };
  const rulesFor = (url: string, signal?: AbortSignal) => {
    const { origin } = new URL(url);
    const cached = cache.get(origin);
    if (cached && cached.expires > now()) return cached.rules;
    const rules = load(origin, signal);
    cache.set(origin, { expires: now() + cacheMs, rules });
    // A cancelled load is not an answer: the next caller asks again.
    rules.catch(() => cache.delete(origin));
    if (cache.size > 1_000) cache.delete(cache.keys().next().value!);

    return rules;
  };

  return {
    allows: async (url, signal) =>
      robotsAllows(await rulesFor(url, signal), url),
    sitemaps: async (url, signal) => (await rulesFor(url, signal)).sitemaps,
    userAgent: options.userAgent,
  };
};
