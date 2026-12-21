// What search saw while it ran, for the checks in `@absolutejs/search/health`:
// search provider calls and their quota, cache store calls, the app's observe
// hook, page reads, the browser renderer, the isolated reader service and
// robots.txt fetches.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Queries, URLs and hostnames are
// never kept: a site is a number, only to count how many differ.

export type SearchHealthSeries =
  "cache" | "hooks" | "provider" | "reader" | "renderer" | "robots";

export type SearchFailureKind =
  | "busy"
  | "credentials"
  | "down"
  | "error"
  | "invalid"
  | "missing"
  | "quota"
  | "rejected"
  | "timeout";

export type SearchHealthEvent = {
  at: number;
  key: string;
  kind: SearchFailureKind | "success";
  ok: boolean;
};

export type SearchHealthCounts = { failed: number; ok: number };

/** A provider's quota from its latest answer. */
export type SearchQuota = { at: number; limit: number; remaining: number };

/** One page read: `ours` when the failure is in this app's own path (DNS
 *  resolver, renderer, reader service), not the site. */
export type SearchPageRead = {
  at: number;
  code?: string;
  ok: boolean;
  ours: boolean;
  site: number;
};

type SearchHealthLog = {
  counts: Map<string, Map<number, SearchHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<SearchHealthSeries, SearchHealthEvent[]>;
  quotas: Map<string, SearchQuota>;
  reads: SearchPageRead[];
  sites: Map<string, number>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/search/health-log");

const isLog = (value: unknown): value is SearchHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "quotas") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: SearchHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    quotas: new Map(),
    reads: [],
    series: new Map(),
    sites: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);
  return fresh;
};

const log = sharedLog();

const capped = <Key>(entries: {
  size: number;
  delete: (key: Key) => boolean;
  keys: () => Iterable<Key>;
}) => {
  for (const key of entries.keys()) {
    if (entries.size <= MAX_KEYS) return;
    entries.delete(key);
  }
};

const count = (
  name: string,
  added: Partial<SearchHealthCounts>,
  when: number,
) => {
  let minutes = log.counts.get(name);
  if (!minutes) {
    minutes = new Map();
    log.counts.set(name, minutes);
    capped(log.counts);
  }
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: SearchHealthSeries, event: SearchHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordSearchSuccess = (
  series: SearchHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  capped(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordSearchProblem = (
  series: SearchHealthSeries,
  key: string,
  kind: SearchFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);
  return chain;
};

const kindOf = (error: unknown): SearchFailureKind => {
  const text = ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  if (
    /ENOENT|Executable doesn't exist|executable.*not found|browserType\.launch/iu.test(
      text,
    )
  )
    return "missing";
  if (/QUOTA_LIMITED|quota_exceeded/u.test(text)) return "quota";
  if (/SUBSCRIPTION_TOKEN_INVALID|credentials are unavailable/iu.test(text))
    return "credentials";
  if (/quota|limit exceeded|LimitExceeded/iu.test(text)) return "quota";
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|access.?denied|forbidden|permission denied|invalid token/iu.test(
      text,
    )
  )
    return "credentials";
  if (
    status === 429 ||
    /rate.?limit|throttl|slow.?down|too many requests/iu.test(text)
  )
    return "busy";
  if (
    status === 408 ||
    status === 504 ||
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text)
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const searchFailureKind = (error: unknown): SearchFailureKind =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordSearchFailure = (
  series: SearchHealthSeries,
  key: string,
  error: unknown,
) => recordSearchProblem(series, key, searchFailureKind(error));

/** Run something and record how it went. */
export const watchSearch = async <Result>(
  series: SearchHealthSeries,
  key: string,
  run: () => Promise<Result> | Result,
): Promise<Result> => {
  try {
    const result = await run();
    recordSearchSuccess(series, key);
    return result;
  } catch (error) {
    recordSearchFailure(series, key, error);
    throw error;
  }
};

/** Brave sends one value per window ("1, 15000": per second, per month);
 *  the last is the longest. */
const lastNumber = (value: string | null) => {
  const part = value?.split(",").at(-1)?.trim();
  const parsed = part ? Number(part) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
};

export const recordSearchQuota = (
  provider: string,
  quota: { limit: string | null; remaining: string | null } | undefined,
  when = Date.now(),
) => {
  const limit = lastNumber(quota?.limit ?? null);
  const remaining = lastNumber(quota?.remaining ?? null);
  if (limit === undefined || remaining === undefined || limit <= 0) return;
  log.quotas.set(provider, { at: when, limit, remaining });
  capped(log.quotas);
};

export const searchQuotas = () => [...log.quotas];

const siteNumber = (url: string) => {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    host = "";
  }
  const known = log.sites.get(host);
  if (known !== undefined) return known;
  const number = log.sites.size + 1;
  if (log.sites.size >= MAX_KEYS) log.sites.clear();
  log.sites.set(host, number);
  return number;
};

/* A failure in this app's own path, whichever site is read. */
const OURS =
  /^(?:dns_unavailable|renderer_failed|renderer_disconnected|reader_[a-z_]+)$/u;

export const recordSearchPageRead = (
  url: string,
  outcome: { code?: string; ok: boolean },
  when = Date.now(),
) => {
  log.reads.push({
    at: when,
    ok: outcome.ok,
    ours: outcome.code !== undefined && OURS.test(outcome.code),
    site: siteNumber(url),
    ...(outcome.code !== undefined && { code: outcome.code }),
  });
  if (log.reads.length >= MAX_EVENTS * 2) log.reads.splice(0, MAX_EVENTS);
};

export const searchPageReads = (since: number) =>
  log.reads.filter((read) => read.at >= since);

export const searchCounts = (
  series: SearchHealthSeries,
  key: string,
  since: number,
) => {
  const total: SearchHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

export const searchHealthEvents = (series: SearchHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearSearchHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
  log.quotas.clear();
  log.reads.length = 0;
  log.sites.clear();
};
