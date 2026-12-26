import {
  recordSearchFailure,
  recordSearchProblem,
  recordSearchSuccess,
  watchSearch,
} from "../healthLog";
import {
  checkWebResult,
  webRedirectGuard,
  isWebReadError,
  WebReadError,
  webReadDiagnostics,
  type WebRedirect,
  type WebRedirectOrigins,
} from "./transport";
import type { ReadWebpageOptions, WebReadResult } from "./index";
/** Typed boundary for a host-managed isolated website reader. The service URL is
 * trusted host configuration; public destination validation stays in the reader. */
export type WebsiteServiceResult = Record<string, unknown> & {
  status: "ok" | "partial" | "error";
  text: string;
  limitations?: string[];
  sources?: { url: string; title?: string; citation?: string }[];
};
export const parseWebsiteServiceResult = (
  value: unknown,
): WebsiteServiceResult => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Website reader returned an invalid response");
  const row = value as Record<string, unknown>;
  if (
    typeof row.text !== "string" ||
    !["ok", "partial", "error"].includes(String(row.status))
  )
    throw new Error("Website reader returned an invalid response");
  if (
    row.limitations !== undefined &&
    (!Array.isArray(row.limitations) ||
      !row.limitations.every((item) => typeof item === "string"))
  )
    throw new Error("Invalid website limitations");
  if (
    row.sources !== undefined &&
    (!Array.isArray(row.sources) ||
      !row.sources.every((source) => {
        if (
          !source ||
          typeof source !== "object" ||
          typeof source.url !== "string"
        )
          return false;
        try {
          const url = new URL(source.url);
          return (
            ["http:", "https:"].includes(url.protocol) &&
            !url.username &&
            !url.password
          );
        } catch {
          return false;
        }
      }))
  )
    throw new Error("Invalid website sources");
  return row as WebsiteServiceResult;
};
export const createWebsiteReaderClient =
  (options: {
    endpoint: string;
    allowedRedirectOrigins?: WebRedirectOrigins;
    fetch?: typeof fetch;
    timeoutMs?: number;
    fallbackReserveMs?: number;
    /** Optional host fallback. Omit to preserve process isolation on service failure.
     * A fallback must not run untrusted synchronous parsing on the application event loop. */
    fallback?: (input: {
      url: string;
      maxPages: number;
      allowedRedirectOrigins?: WebRedirectOrigins;
      mode: "auto" | "browser";
      signal: AbortSignal;
    }) => Promise<WebsiteServiceResult>;
  }) =>
  async (input: {
    url: string;
    maxPages?: number;
    mode?: "auto" | "browser";
    signal?: AbortSignal;
  }) => {
    const timeoutMs = options.timeoutMs ?? 85000,
      reserveMs = options.fallback ? (options.fallbackReserveMs ?? 15000) : 0;
    if (!(reserveMs >= 0 && timeoutMs > reserveMs))
      throw new Error("Reader deadline must reserve fallback time");
    const signal = AbortSignal.any([
      ...(input.signal ? [input.signal] : []),
      AbortSignal.timeout(timeoutMs),
    ]);
    signal.throwIfAborted();
    const origins = options.allowedRedirectOrigins;
    const guard = webRedirectGuard(origins);
    const verify = (result: WebsiteServiceResult) => {
      if (result.status !== "error") {
        for (const source of result.sources ?? []) guard(input.url, source.url);
        if (typeof result.finalUrl === "string")
          checkWebResult(
            input.url,
            {
              url: result.finalUrl,
              redirects: result.redirects as WebRedirect[] | undefined,
            },
            origins,
          );
      }
      return result;
    };
    const request = {
      ...(origins?.length ? { allowedRedirectOrigins: origins } : {}),
      url: input.url,
      maxPages: input.maxPages ?? 8,
      mode: input.mode ?? ("auto" as const),
    };
    if (
      !Number.isInteger(request.maxPages) ||
      request.maxPages < 1 ||
      request.maxPages > 12
    )
      throw new Error("Reader page limit must be 1–12");
    try {
      const response = await (options.fetch ?? fetch)(options.endpoint, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(timeoutMs - reserveMs),
        ]),
      });
      if (
        response.redirected ||
        (response.status >= 300 && response.status < 400)
      )
        throw new WebReadError(
          "blocked_url",
          "Reader service redirects are disabled.",
        );
      if (response.status === 503) {
        recordSearchProblem("reader", "service", "busy");
        return {
          status: "error" as const,
          text: "",
          error: {
            code: "reader_busy",
            message:
              "Website reader is busy. Retry shortly; this is not evidence of missing information.",
            retryAfterSeconds: 2,
          },
        };
      }
      if (response.status === 502 && !options.fallback) {
        const value: unknown = await response.json().catch(() => null);
        if (value && typeof value === "object") {
          const failure = Reflect.get(value, "error");
          const code =
            failure && typeof failure === "object"
              ? Reflect.get(failure, "code")
              : undefined;
          if (
            [
              "reader_deadline",
              "reader_worker_exit",
              "reader_protocol_error",
              "reader_parse_failed",
              "renderer_disconnected",
              "reader_failed",
            ].includes(code)
          ) {
            recordSearchProblem(
              "reader",
              "service",
              code === "reader_deadline" ? "timeout" : "error",
            );
            return {
              status: "error" as const,
              text: "",
              ...webReadDiagnostics(value),
              error: {
                code: code as string,
                message: `Isolated website reader failed (${code}).`,
              },
            };
          }
        }
      }
      if (!response.ok)
        throw new Error(`Website reader returned ${response.status}`);
      const result = parseWebsiteServiceResult(await response.json());
      signal.throwIfAborted();
      recordSearchSuccess("reader", "service");
      return verify(result);
    } catch (error) {
      if (isWebReadError(error) && error.code === "blocked_url") throw error;
      signal.throwIfAborted();
      recordSearchFailure("reader", "service", error);
      const { fallback } = options;
      if (!fallback)
        return {
          status: "error" as const,
          text: "",
          error: {
            code: "reader_unavailable",
            message:
              "Website reader unavailable. Retry shortly; no website evidence was retrieved.",
          },
        };
      const result = parseWebsiteServiceResult(
        await watchSearch("reader", "fallback", () =>
          fallback({ ...request, signal }),
        ),
      );
      signal.throwIfAborted();
      return {
        ...verify(result),
        limitations: [
          ...(result.limitations ?? []),
          "Browser service unavailable; static fallback may omit JavaScript-only evidence.",
        ],
      };
    }
  };

/** Adapt an isolated website reader to the exact single-page research contract. */
export const createWebpageReaderClient = (
  options: Parameters<typeof createWebsiteReaderClient>[0],
) => {
  const read = createWebsiteReaderClient(options);
  return async (input: ReadWebpageOptions): Promise<WebReadResult> => {
    const result = await read({
      url: input.url,
      maxPages: 1,
      mode: input.mode,
      signal: input.signal,
    });
    if (
      input.allowedRedirectOrigins &&
      result.status !== "error" &&
      typeof result.finalUrl === "string"
    )
      checkWebResult(
        input.url,
        {
          url: result.finalUrl,
          redirects: result.redirects as WebRedirect[] | undefined,
        },
        input.allowedRedirectOrigins,
      );
    if (result.status === "error") {
      const error = result.error as
        { code?: string; message?: string } | undefined;
      throw new WebReadError(
        error?.code ?? "reader_unavailable",
        error?.message ?? "Isolated page read failed",
        webReadDiagnostics({ ...result, url: input.url }),
      );
    }
    const documents = result.documents as
      | Array<{
          sourceId: string;
          text: string;
          fullText?: string;
          truncated?: boolean;
          sourceTruncated?: boolean;
        }>
      | undefined;
    const sources = result.sources as
      Array<{ id: string; url: string }> | undefined;
    const source = sources?.length === 1 ? sources[0] : undefined;
    const document = documents?.length === 1 ? documents[0] : undefined;
    if (
      !source ||
      !document ||
      source.id !== document.sourceId ||
      typeof document.text !== "string" ||
      typeof result.finalUrl !== "string" ||
      source.url !== result.finalUrl ||
      result.url !== input.url ||
      typeof result.fetchedAt !== "string" ||
      !Number.isFinite(Date.parse(result.fetchedAt)) ||
      !["http", "browser"].includes(String(result.method)) ||
      !Array.isArray(result.attempts) ||
      !Array.isArray(result.redirects) ||
      !result.evidence ||
      typeof result.evidence !== "object"
    )
      throw new Error(
        "Reader did not return attributable single-page evidence",
      );
    const evidence = result.evidence as WebReadResult["evidence"];
    if (![evidence.links, evidence.images, evidence.media].every(Array.isArray))
      throw new Error("Invalid page evidence");
    const limit = Math.max(1000, Math.min(input.maxChars ?? 24000, 100000));
    const fullText =
      typeof document.fullText === "string" ? document.fullText : document.text;
    return {
      status: result.status,
      url: input.url,
      finalUrl: result.finalUrl,
      title: typeof result.title === "string" ? result.title : null,
      text: fullText.slice(0, limit),
      fullText,
      originalChars: fullText.length,
      method: result.method as WebReadResult["method"],
      truncated:
        result.truncated === true ||
        document.truncated === true ||
        document.text.length > limit,
      fetchedAt: result.fetchedAt,
      attempts: result.attempts as WebReadResult["attempts"],
      redirects: result.redirects as WebReadResult["redirects"],
      evidence,
      limitations: result.limitations ?? [],
    };
  };
};
