import {
  createRedirectPolicy,
  isPublicNetworkAddress,
  networkAddressBlockReason,
  pinnedPublicRequest,
} from "@absolutejs/egress/transport";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

import type { WebReadAttempt } from "./index";

/** Allowlisted diagnostic data; never carries transport messages, headers or content. */
export type WebReadFailureDetails = {
  stage: "url" | "dns" | "request" | "decode" | "navigation" | "render";
  blockReason?: string;
  redirectHop?: number;
  transportCode?: string;
  limitBytes?: number;
};
const blockReasons = new Set([
  "redirect_policy",
  "unsupported_protocol",
  "url_credentials",
  "nonstandard_port",
  "local_hostname",
  "empty_dns",
  "ipv4_this_network",
  "ipv4_private",
  "ipv4_loopback",
  "ipv4_multicast_reserved",
  "ipv4_shared",
  "ipv4_link_local",
  "ipv4_protocol_assignment",
  "ipv4_documentation",
  "ipv4_transition",
  "ipv4_benchmark",
  "invalid_address",
  "ipv6_non_global",
  "ipv6_transition",
  "ipv6_special",
  "ipv6_documentation",
]);
const transportCodes = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "HPE_HEADER_OVERFLOW",
  "ERR_RESPONSE_BODY_TOO_LARGE",
  "ERR_BUFFER_TOO_LARGE",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_NOT_YET_VALID",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "Z_DATA_ERROR",
]);
export const webReadFailureDetails = (
  value: unknown,
): WebReadFailureDetails | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const stage = Reflect.get(value, "stage");
  if (
    !["url", "dns", "request", "decode", "navigation", "render"].includes(stage)
  )
    return undefined;
  const code = Reflect.get(value, "transportCode"),
    limit = Reflect.get(value, "limitBytes");
  const reason = Reflect.get(value, "blockReason"),
    hop = Reflect.get(value, "redirectHop");
  return {
    stage,
    ...(typeof reason === "string" && blockReasons.has(reason)
      ? { blockReason: reason }
      : {}),
    ...(Number.isInteger(hop) && hop >= 0 && hop <= 5
      ? { redirectHop: hop as number }
      : {}),
    ...(typeof code === "string" && transportCodes.has(code)
      ? { transportCode: code }
      : {}),
    ...(Number.isSafeInteger(limit) && limit > 0
      ? { limitBytes: limit as number }
      : {}),
  };
};
/** Normalize known transport causes without serializing provider-controlled messages. */
export const webTransportFailure = (
  error: unknown,
  stage: WebReadFailureDetails["stage"],
  limitBytes?: number,
): WebReadError => {
  if (isWebReadError(error)) return error;
  let current = error,
    transportCode: string | undefined;
  for (
    let depth = 0;
    depth < 4 && current && typeof current === "object";
    depth++
  ) {
    const code = Reflect.get(current, "code");
    if (typeof code === "string" && transportCodes.has(code)) {
      transportCode = code;
      break;
    }
    current = Reflect.get(current, "cause");
  }
  let code = "fetch_failed";
  if (transportCode === "ENOTFOUND") code = "dns_not_found";
  else if (transportCode === "EAI_AGAIN") code = "dns_unavailable";
  else if (transportCode === "HPE_HEADER_OVERFLOW")
    code = "response_headers_too_large";
  else if (
    ["ERR_RESPONSE_BODY_TOO_LARGE", "ERR_BUFFER_TOO_LARGE"].includes(
      transportCode ?? "",
    )
  )
    code = "response_body_too_large";
  else if (
    transportCode === "ETIMEDOUT" ||
    (error instanceof Error && error.name === "TimeoutError")
  )
    code = "timeout";
  else if (error instanceof Error && error.name === "AbortError")
    code = "aborted";
  else if (
    transportCode?.includes("CERT") ||
    transportCode === "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
  )
    code = "tls_error";
  else if (
    ["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH"].includes(
      transportCode ?? "",
    )
  )
    code = "connection_failed";
  else if (stage === "decode") code = "response_decode_failed";
  return new WebReadError(code, `Website retrieval failed (${code}).`, {
    attempts: [],
    failure: {
      stage,
      ...(transportCode ? { transportCode } : {}),
      ...((code === "response_headers_too_large" ||
        code === "response_body_too_large") &&
      limitBytes
        ? { limitBytes }
        : {}),
    },
  });
};

/** Diagnostic metadata only: no page bodies, headers, URL credentials, queries or fragments. */
export type WebReadDiagnostics = {
  url?: string;
  finalUrl?: string;
  method?: "http" | "browser";
  attempts: WebReadAttempt[];
  failure?: WebReadFailureDetails;
};
const diagnosticUrl = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return undefined;
    return `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
};
/** Copy only bounded diagnostic fields from an isolated reader response. */
export const webReadDiagnostics = (value: {
  url?: unknown;
  finalUrl?: unknown;
  method?: unknown;
  attempts?: unknown;
  failure?: unknown;
}): WebReadDiagnostics => ({
  failure: webReadFailureDetails(value.failure),
  url: diagnosticUrl(value.url),
  finalUrl: diagnosticUrl(value.finalUrl),
  method:
    value.method === "http" || value.method === "browser"
      ? value.method
      : undefined,
  attempts: Array.isArray(value.attempts)
    ? value.attempts.slice(0, 16).flatMap((attempt) => {
        if (
          !attempt ||
          typeof attempt !== "object" ||
          !["http", "browser"].includes(attempt.method) ||
          typeof attempt.status !== "string" ||
          !/^[a-z_]{1,64}$/u.test(attempt.status)
        )
          return [];
        return [
          {
            method: attempt.method as "http" | "browser",
            status: attempt.status,
            ...(webReadFailureDetails(attempt.failure)
              ? { failure: webReadFailureDetails(attempt.failure) }
              : {}),
            ...(Array.isArray(attempt.resourceFailures)
              ? {
                  resourceFailures: attempt.resourceFailures
                    .slice(0, 8)
                    .flatMap((v: unknown) => {
                      const safe = webReadFailureDetails(v);
                      return safe ? [safe] : [];
                    }),
                }
              : {}),
            ...(Number.isInteger(attempt.httpStatus) &&
            attempt.httpStatus >= 100 &&
            attempt.httpStatus <= 599
              ? { httpStatus: attempt.httpStatus as number }
              : {}),
            ...(Number.isInteger(attempt.extractedChars) &&
            attempt.extractedChars >= 0
              ? { extractedChars: attempt.extractedChars as number }
              : {}),
          },
        ];
      })
    : [],
});

// Package entrypoints are bundled independently; constructor identity is not shared.
const WEB_READ_ERROR = Symbol.for("@absolutejs/rag/WebReadError");
export class WebReadError extends Error {
  readonly [WEB_READ_ERROR] = true;
  constructor(
    public code: string,
    message: string,
    public diagnostics?: WebReadDiagnostics,
  ) {
    super(message);
    this.name = "WebReadError";
  }
}
export const isWebReadError = (error: unknown): error is WebReadError =>
  error instanceof Error &&
  Reflect.get(error, WEB_READ_ERROR) === true &&
  typeof Reflect.get(error, "code") === "string";
export const isPublicWebAddress = (address: string) =>
  isPublicNetworkAddress(address);
export type WebRedirect = {
  from: string;
  to: string;
  kind: "http" | "client";
  status?: number;
};
export type WebFetchResult = {
  redirects?: WebRedirect[];
  url: string;
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
};
/** Where a read may be sent on to: exact HTTPS origins, or `"public"` for any
 * public HTTP(S) address, for a reader whose job is the open web. Every hop is
 * still checked and pinned, so private addresses stay refused either way. */
export type WebRedirectOrigins = readonly string[] | "public";
export type WebFetchOptions = {
  signal?: AbortSignal;
  allowedRedirectOrigins?: WebRedirectOrigins;
  redirect?: "follow" | "manual";
  maxBytes?: number;
  maxHeaderBytes?: number;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
};
const blockedUrl = (reason: string, stage: "url" | "dns", redirectHop = 0) =>
  new WebReadError("blocked_url", "Source excluded by public-network policy.", {
    attempts: [],
    failure: { stage, blockReason: reason, redirectHop },
  });
export const validatePublicWebUrl = (raw: string, redirectHop = 0) => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebReadError(
      "invalid_url",
      "Provide a valid public HTTP or HTTPS URL.",
    );
  }
  if (!["http:", "https:"].includes(url.protocol))
    throw blockedUrl("unsupported_protocol", "url", redirectHop);
  if (url.username || url.password)
    throw blockedUrl("url_credentials", "url", redirectHop);
  if (url.port && !["80", "443"].includes(url.port))
    throw blockedUrl("nonstandard_port", "url", redirectHop);
  const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (host === "localhost" || /\.(?:localhost|local|internal)$/u.test(host))
    throw blockedUrl("local_hostname", "url", redirectHop);
  if (isIP(host)) {
    const reason = networkAddressBlockReason(host);
    if (reason) throw blockedUrl(reason, "url", redirectHop);
  }
  return url;
};
/** Keep origin and method decisions shared with agent fetch. Never trust a
 * Location, custom renderer or injected reader to authorize its own hop. */
export function webRedirectGuard(origins: WebRedirectOrigins = []) {
  const anyPublic = origins === "public";
  let plan: ReturnType<typeof createRedirectPolicy>;
  try {
    plan = createRedirectPolicy(anyPublic ? [] : origins);
  } catch {
    throw blockedUrl("redirect_policy", "url");
  }
  return (
    from: string,
    target: string,
    method = "GET",
    status = 302,
    hop = 0,
  ) => {
    const source = validatePublicWebUrl(from);
    if (!URL.canParse(target, source))
      throw blockedUrl("redirect_policy", "url", hop);
    const next = validatePublicWebUrl(new URL(target, source).href, hop);
    // In public mode both ends are already public: the method rules of a
    // same-origin redirect still decide, and nothing replays a write.
    const decision = plan(anyPublic ? next : source, next, method, status);
    if (!decision) throw blockedUrl("redirect_policy", "url", hop);
    return { ...decision, crossed: source.origin !== next.origin, next };
  };
}

export function checkWebResult(
  start: string,
  result: { url: string; redirects?: WebRedirect[] },
  origins?: WebRedirectOrigins,
) {
  const guard = webRedirectGuard(origins);
  let current = start;
  for (const step of result.redirects ?? []) {
    guard(current, step.from);
    current = guard(step.from, step.to, "GET", step.status).next.href;
  }
  guard(current, result.url);
}

/** Pin the validated DNS answer into the connection, including every redirect. */
export const fetchPublicWebResource = async (
  raw: string,
  options: WebFetchOptions = {},
): Promise<WebFetchResult> => {
  const signal = options.signal ?? AbortSignal.timeout(15000);
  const maxBytes = options.maxBytes ?? 5_000_000;
  let url = validatePublicWebUrl(raw);
  const redirects: WebRedirect[] = [];
  const guard = webRedirectGuard(options.allowedRedirectOrigins);
  let headers = new Headers(options.headers);
  let method = (options.method ?? "GET").toUpperCase();
  let body = options.body;
  for (let hop = 0; hop <= 5; hop++) {
    signal.throwIfAborted();
    const host = url.hostname.replace(/^\[|\]$/gu, "");
    const addresses = await lookup(host, { all: true }).catch((error) => {
      throw webTransportFailure(error, "dns");
    });
    if (!addresses.length) throw blockedUrl("empty_dns", "dns", hop);
    for (const { address } of addresses) {
      const reason = networkAddressBlockReason(address);
      if (reason) throw blockedUrl(reason, "dns", hop);
    }
    signal.throwIfAborted();
    const selected =
      addresses.find(({ family }) => family === 4) ?? addresses[0]!;
    const incoming = await pinnedPublicRequest(
      new Request(url, {
        method,
        body,
        signal,
        headers: {
          "user-agent": "AbsoluteJSReader/1.0",
          accept: "*/*",
          "accept-encoding": "identity",
          ...Object.fromEntries(headers),
          host: url.host,
        },
      }),
      {
        hostname: host,
        address: selected.address,
        maxResponseBytes: maxBytes,
        maxResponseHeaderBytes: options.maxHeaderBytes ?? 65_536,
      },
    ).catch((error) => {
      const failure = webTransportFailure(error, "request");
      if (failure.diagnostics?.failure) {
        if (failure.code === "response_headers_too_large")
          failure.diagnostics.failure.limitBytes =
            options.maxHeaderBytes ?? 65_536;
        if (failure.code === "response_body_too_large")
          failure.diagnostics.failure.limitBytes = maxBytes;
      }
      throw failure;
    });
    let data: Uint8Array = new Uint8Array(await incoming.arrayBuffer());
    const encoding = incoming.headers.get("content-encoding");
    const limits = { maxOutputLength: maxBytes };
    try {
      if (encoding === "gzip") data = gunzipSync(data, limits);
      else if (encoding === "br") data = brotliDecompressSync(data, limits);
      else if (encoding === "deflate") data = inflateSync(data, limits);
    } catch (error) {
      throw webTransportFailure(error, "decode", maxBytes);
    }
    const response: WebFetchResult = {
      url: url.href,
      status: incoming.status,
      headers: Object.fromEntries(
        [...incoming.headers].filter(
          ([key]) =>
            ![
              "content-encoding",
              "content-length",
              "transfer-encoding",
              "set-cookie",
            ].includes(key),
        ),
      ),
      body: data,
    };
    if (options.redirect === "manual") return response;
    if (
      [301, 302, 303, 307, 308].includes(response.status) &&
      response.headers.location
    ) {
      const plan = guard(
        url.href,
        response.headers.location,
        method,
        response.status,
        hop + 1,
      );
      const { next } = plan;
      redirects.push({
        from: url.href,
        to: next.href,
        kind: "http",
        status: response.status,
      });
      url = next;
      method = plan.method;
      body = undefined;
      if (plan.crossed) headers = new Headers();
      else if (plan.dropBodyHeaders)
        for (const key of [
          "content-type",
          "content-encoding",
          "content-language",
          "content-location",
        ])
          headers.delete(key);
      continue;
    }
    return { ...response, redirects };
  }
  throw new WebReadError(
    "redirect_limit",
    "The site exceeded the redirect limit.",
  );
};
