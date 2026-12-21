/**
 * `@absolutejs/search/health` — the health checks of search, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * All of them are for the team.
 *
 *   const checker = createHealthChecker({ checks: createSearchHealthChecks() });
 *
 * Nothing to wire, and quiet is never broken: an app that hasn't searched or
 * read a page passes. A website that is down is the website's problem; these
 * checks fail when this app's own path is. No message holds a query, URL or
 * hostname.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  searchCounts,
  searchHealthEvents,
  searchPageReads,
  searchQuotas,
  type SearchFailureKind,
  type SearchHealthEvent,
  type SearchHealthSeries,
} from "./healthLog";

export { clearSearchHealthLog, type SearchHealthEvent } from "./healthLog";

export type SearchHealthCheckName =
  | "search_provider"
  | "search_quota"
  | "search_page_reads"
  | "search_renderer"
  | "search_reader_service"
  | "search_robots"
  | "search_cache"
  | "search_hooks";

export type SearchHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  A refused key, a used-up quota or a missing browser fail at once. */
  failAfter?: number;
  /** Share of calls to the app's hooks failing that warns. Default 0.01. */
  warnShare?: number;
  /** Share of the provider's quota left that warns. Default 0.1. */
  quotaShare?: number;
  /** Different sites that must fail to be reached before it is this app's
   *  network, not theirs. Default 5. */
  sitesToJudge?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly SearchHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<SearchHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/search";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SHARE = 0.01;
const DEFAULT_QUOTA_SHARE = 0.1;
const DEFAULT_SITES = 5;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* Failing to reach a site at all: when most sites fail this way, it is the
 * network this app reads through. */
const UNREACHABLE =
  /^(?:timeout|connection_failed|fetch_failed|dns_not_found|tls_error)$/u;

/* These stay until something changes, so one is enough. */
const LASTING: readonly SearchHealthEvent["kind"][] = [
  "credentials",
  "missing",
  "quota",
];
const REASONS: Partial<Record<SearchFailureKind, string>> = {
  busy: ": it is rate limiting the calls",
  credentials: ": the key is missing or refused",
  down: ": it can't be reached",
  invalid: ": its answers can't be read",
  missing: ": the browser isn't installed where it is looked for",
  quota: ": the plan's quota is used up",
  rejected: ": it refuses what is sent",
  timeout: ": it doesn't answer in time",
};
const READ_REASONS: Record<string, string> = {
  dns_unavailable: ": the DNS resolver can't be reached",
  reader_busy: ": the reader service is busy",
  reader_unavailable: ": the reader service can't be reached",
  renderer_disconnected: ": the browser keeps closing",
  renderer_failed: ": the browser fails",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly SearchHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly SearchHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

/* For what people can do without: it never takes the status page down. */
const atMostWarn = (result: CheckResult): CheckResult =>
  result.status === "fail" ? { ...result, status: "warn" } : result;

export const createSearchHealthChecks = (options: SearchHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const warnShare = options.warnShare ?? DEFAULT_WARN_SHARE;
  const quotaShare = options.quotaShare ?? DEFAULT_QUOTA_SHARE;
  const sitesToJudge = options.sitesToJudge ?? DEFAULT_SITES;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: SearchHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: SearchHealthSeries,
    words: { failed: string; working: string },
    settings: { share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = searchHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = searchCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    const some = parts.find(
      ({ failures, share }) => failures.length > 0 && share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "search_provider",
    {
      impact: "partial_outage",
      summary:
        "Web searches fail, so answers that need the web go without it. A missing or refused key, or a used-up quota, fails at once. Queries the provider can't take (too long, a filter it lacks) are the caller's and don't count.",
      title: "Web search",
    },
    () =>
      judge("provider", {
        failed: "Searching the web failed",
        working: "Web searches work",
      }),
  );

  add(
    "search_quota",
    {
      summary:
        "The search plan's quota is nearly used up; searches fail once it is. Raise the plan or expect search to stop.",
      title: "Search quota",
    },
    () => {
      const low = searchQuotas().filter(
        ([, quota]) =>
          quota.at >= now() - windowMs &&
          quota.remaining / quota.limit < quotaShare,
      );
      const observed = Object.fromEntries(
        searchQuotas().map(([provider, quota]) => [
          provider,
          { limit: quota.limit, remaining: quota.remaining },
        ]),
      );
      const [first] = low;
      return first
        ? verdict(
            "warn",
            `${first[0]} has ${first[1].remaining} of ${first[1].limit} searches left`,
            observed,
          )
        : verdict("pass", "Search quota has room", observed);
    },
  );

  add(
    "search_page_reads",
    {
      impact: "partial_outage",
      summary:
        "Pages can't be read because of this app's own path: its DNS resolver, its browser, its reader service, or its network when most sites can't be reached. A site that is down or blocks readers is that site's problem and doesn't count.",
      title: "Reading web pages",
    },
    () => {
      const reads = searchPageReads(now() - windowMs);
      const ours = reads.filter((read) => !read.ok && read.ours);
      const lastOk = reads.findLastIndex((read) => read.ok);
      // Reads are kept in the order they finished; several can share a
      // millisecond, so the clock can't say which came last.
      const oursInRow = reads
        .slice(lastOk + 1)
        .filter((read) => !read.ok && read.ours);
      const sitesBy = (keep: (read: (typeof reads)[number]) => boolean) =>
        new Set(reads.filter(keep).map((read) => read.site)).size;
      const unreachable = sitesBy(
        (read) => !read.ok && UNREACHABLE.test(read.code ?? ""),
      );
      const reached = sitesBy((read) => read.ok);
      const observed = {
        failed: reads.filter((read) => !read.ok).length,
        ours: ours.length,
        reached,
        reads: reads.length,
        unreachable,
        windowMs,
      };
      const why = (list: typeof reads) => {
        const [first] = list;
        return first && list.every((read) => read.code === first.code)
          ? (READ_REASONS[first.code ?? ""] ?? "")
          : "";
      };
      if (oursInRow.length >= failAfter)
        return verdict(
          "fail",
          `Reading pages failed ${times(oursInRow.length)} in a row${why(oursInRow)}`,
          observed,
        );
      if (
        unreachable >= sitesToJudge &&
        unreachable / (unreachable + reached) >= BROKEN_SHARE
      )
        return verdict(
          "fail",
          `${unreachable} of ${unreachable + reached} sites can't be reached ${inWindow}: the network pages are read through`,
          observed,
        );
      if (ours.length > 0)
        return verdict(
          "warn",
          `Reading pages failed ${times(ours.length)} ${inWindow}${why(ours)}`,
          observed,
        );
      return verdict("pass", "Pages can be read", observed);
    },
  );

  add(
    "search_renderer",
    {
      impact: "partial_outage",
      summary:
        "The browser that reads pages built by JavaScript can't start or keeps closing, so those pages come back thin or not at all.",
      title: "Page browser",
    },
    () =>
      judge("renderer", {
        failed: "The page browser failed",
        working: "The page browser works",
      }),
  );

  add(
    "search_reader_service",
    {
      impact: "partial_outage",
      summary:
        "The isolated reader service can't be reached, is busy or fails, so pages and sites aren't read (or are read by the fallback without a browser).",
      title: "Reader service",
    },
    () =>
      judge("reader", {
        failed: "The reader service failed",
        working: "The reader service answers",
      }),
  );

  add(
    "search_robots",
    {
      summary:
        "robots.txt files can't be fetched, so every page of those sites is refused as a precaution. Many sites at once points at this app's network.",
      title: "Reading robots.txt",
    },
    () => {
      const since = now() - windowMs;
      const counts = searchCounts("robots", "fetch", since);
      const total = counts.failed + counts.ok;
      const observed = { ...counts, windowMs };
      if (total >= ATTEMPTS_TO_JUDGE && counts.failed / total >= BROKEN_SHARE)
        return verdict(
          "warn",
          `${counts.failed} of ${total} robots.txt files couldn't be fetched ${inWindow}, so their sites' pages are refused`,
          observed,
        );
      return verdict("pass", "robots.txt files are fetched", observed);
    },
  );

  add(
    "search_cache",
    {
      summary:
        "The search cache's store fails. Searches still work, but each one goes to the provider and is paid for.",
      title: "Search cache",
    },
    () =>
      atMostWarn(
        judge("cache", {
          failed: "The search cache's store failed",
          working: "The search cache's store works",
        }),
      ),
  );

  add(
    "search_hooks",
    {
      summary:
        "The app's `observe` hook on the search provider throws, so the search it reports fails. If it records usage or billing, that record is missing too.",
      title: "The app's search hooks",
    },
    () =>
      atMostWarn(
        judge(
          "hooks",
          {
            failed: "The app's search hook failed",
            working: "The app's search hook works",
          },
          { share: warnShare },
        ),
      ),
  );

  return checks;
};
