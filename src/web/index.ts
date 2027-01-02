import { recordSearchPageRead } from "../healthLog";
import {
  extractWebEvidence,
  hasIncompleteAppContent,
  hasEmptyAppRoot,
  type WebEvidence,
} from "./evidence";
import type { WebRedirect, WebRedirectOrigins } from "./transport";
import { websiteHtmlText } from "./text";
import { webpageMarkdown } from "./markdown";
import type { WebRobotsPolicy } from "./robots";
export type { WebEvidence, WebLink, WebImage, WebMedia } from "./evidence";
export type { WebRedirect, WebRedirectOrigins } from "./transport";
import {
  checkWebResult,
  webRedirectGuard,
  fetchPublicWebResource,
  validatePublicWebUrl,
  WebReadError,
  isWebReadError,
  webReadFailureDetails,
  type WebFetchResult,
  type WebReadFailureDetails,
} from "./transport";
export {
  fetchPublicWebResource,
  validatePublicWebUrl,
  isPublicWebAddress,
  webReadDiagnostics,
  webReadFailureDetails,
  webTransportFailure,
  WebReadError,
  isWebReadError,
} from "./transport";
export type {
  WebFetchResult,
  WebFetchOptions,
  WebReadFailureDetails,
  WebReadDiagnostics,
} from "./transport";
export type WebReadAttempt = {
  method: "http" | "browser";
  status: string;
  httpStatus?: number;
  extractedChars?: number;
  failure?: WebReadFailureDetails;
  resourceFailures?: WebReadFailureDetails[];
};
export type WebReadResult = {
  status: "ok" | "partial" | "error";
  url: string;
  finalUrl: string;
  title: string | null;
  text: string;
  /** Complete extracted source, independent of the model-facing preview budget. */
  fullText?: string;
  originalChars?: number;
  /** With `markdown: true`: the page's own content as Markdown, without menus,
   *  banners and footers. Never cut short. A document, or a page with nothing
   *  left after that, gives its text. */
  markdown?: string;
  method: "http" | "browser";
  truncated: boolean;
  attempts: WebReadAttempt[];
  failure?: WebReadFailureDetails;
  error?: { code: string; message: string };
  fetchedAt: string;
  redirects: WebRedirect[];
  evidence: WebEvidence;
  limitations: string[];
};
export type WebRenderer = (
  url: string,
  options: { signal: AbortSignal; allowedRedirectOrigins?: WebRedirectOrigins },
) => Promise<{
  html: string;
  text?: string;
  url: string;
  status: number;
  redirects?: WebRedirect[];
  settled?: boolean;
  resourceFailures?: WebReadFailureDetails[];
}>;
/** Reads a non-HTML response (a PDF, an Office file) into text. Search reads
 * HTML and plain text itself; anything else needs a host-supplied reader, so
 * the web reader stays free of document-parsing dependencies. */
export type WebDocumentReader = (input: {
  body: Uint8Array;
  contentType: string;
  url: string;
}) => Promise<{ text: string; title?: string | null }>;
export type ReadWebpageOptions = {
  url: string;
  allowedRedirectOrigins?: WebRedirectOrigins;
  readDocument?: WebDocumentReader;
  render?: WebRenderer;
  signal?: AbortSignal;
  maxChars?: number;
  mode?: "auto" | "browser";
  /** Also give the page's own content as Markdown. */
  markdown?: boolean;
  fetchResource?: typeof fetchPublicWebResource;
  /** Obey the site's robots.txt and declare this reader's user agent. A page
   *  the rules refuse is not fetched or rendered: the read fails with
   *  `robots_disallowed`. */
  robots?: WebRobotsPolicy;
};
const ROBOTS_REFUSAL = {
  code: "robots_disallowed",
  message: "The site's robots.txt does not allow this page to be read.",
};
const messageFor = (error: unknown) =>
  error instanceof Error ? error.message : "Website retrieval failed.";
const codeFor = (error: unknown) =>
  isWebReadError(error)
    ? error.code
    : error instanceof Error &&
        /^(?:AbortError|TimeoutError)$/u.test(error.name)
      ? "timeout"
      : "fetch_failed";
const cleanHtml = websiteHtmlText;
const titleOf = (html: string) => {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(html)?.[1];
  return title
    ? websiteHtmlText(`<html><body>${title}</body></html>`)
        .replace(/\s+/gu, " ")
        .trim() || null
    : null;
};
const PAGE_BYTES = 5_000_000;
const PDF_BYTES = 20_000_000;
const pdfPath = (url: string) => /\.pdf$/iu.test(new URL(url).pathname);
const pdfSignature = (body: Uint8Array) =>
  body[0] === 0x25 &&
  body[1] === 0x50 &&
  body[2] === 0x44 &&
  body[3] === 0x46 &&
  body[4] === 0x2d;
const pdfResponse = (response: WebFetchResult) =>
  response.status === 200 &&
  /^(?:application\/(?:pdf|octet-stream))?$/iu.test(
    response.headers["content-type"]?.split(";")[0]?.trim() ?? "",
  ) &&
  pdfSignature(response.body);
const isPlainText = (mime: string) =>
  mime === "" ||
  /^text\/|\/(?:json|xml|csv|markdown)\b|\+(?:json|xml)\b/iu.test(mime);
const isShell = (html: string, text: string) =>
  text.length < 300 ||
  hasIncompleteAppContent(html) ||
  /(?:enable|requires?|turn on)\s+javascript|javascript\s+(?:is\s+)?(?:disabled|required)/iu.test(
    text,
  ) ||
  hasEmptyAppRoot(html);
const isChallenge = (text: string) =>
  /verify (?:that )?you are human|checking your browser|just a moment|enable javascript and cookies to continue|access denied/iu.test(
    text.slice(0, 1000),
  );
/** Read prepared evidence, escalating thin HTML shells to a host-supplied browser. */
export const readWebpage = async (
  options: ReadWebpageOptions,
): Promise<WebReadResult> => {
  const read = await readOnce(options);
  // A read the caller cancelled says nothing about the site or this app; one
  // whose deadline ran out does.
  const reason: unknown = options.signal?.reason;
  const cancelled =
    options.signal?.aborted === true &&
    !(reason instanceof Error && reason.name === "TimeoutError");
  if (!cancelled)
    recordSearchPageRead(options.url, {
      ok: read.status === "ok" || read.status === "partial",
      ...(read.error && { code: read.error.code }),
    });
  return read;
};

const readOnce = async (
  options: ReadWebpageOptions,
): Promise<WebReadResult> => {
  const allowedRedirectOrigins = Array.isArray(options.allowedRedirectOrigins)
    ? [...options.allowedRedirectOrigins]
    : options.allowedRedirectOrigins;
  const attempts: WebReadAttempt[] = [];
  const redirects: WebRedirect[] = [];
  const limitations = [
    "A page read is not exhaustive company research. Image labels are evidence supplied by the site, not independently verified customer relationships. Videos are not watched or transcribed unless caption text is returned.",
  ];
  let evidence: WebEvidence = {
    links: [],
    images: [],
    media: [],
    canonicalUrl: null,
  };
  const signal = options.signal ?? AbortSignal.timeout(45000);
  const maxChars = Math.max(1000, Math.min(options.maxChars ?? 24000, 100000));
  let finalUrl = options.url,
    text = "",
    title: string | null = null,
    method: "http" | "browser" = "http";
  let failure: WebReadFailureDetails | undefined;
  /** The HTML `text` came from, when it came from HTML. */
  let source: string | null = null;
  const markdown = () =>
    (source === null ? "" : webpageMarkdown(source, finalUrl)) || text;
  const result = (
    status: WebReadResult["status"],
    error?: WebReadResult["error"],
  ): WebReadResult => ({
    status,
    url: options.url,
    finalUrl,
    title,
    text: text.slice(0, maxChars),
    fullText: text,
    originalChars: text.length,
    ...(options.markdown && status !== "error" ? { markdown: markdown() } : {}),
    method,
    truncated: text.length > maxChars,
    attempts,
    redirects,
    evidence,
    limitations,
    failure,
    fetchedAt: new Date().toISOString(),
    ...(error ? { error } : {}),
  });
  const refused = async (url: string) =>
    options.robots ? !(await options.robots.allows(url, signal)) : false;
  try {
    validatePublicWebUrl(options.url);
    webRedirectGuard(allowedRedirectOrigins);
    if (await refused(options.url)) {
      attempts.push({ method: "http", status: "robots_disallowed" });
      return result("error", ROBOTS_REFUSAL);
    }
    let response: WebFetchResult | undefined;
    try {
      // Only a document-capable reader requesting a PDF gets a larger
      // transport budget. Validate the returned bytes before any decoding.
      const maxBytes =
        options.readDocument && pdfPath(options.url) ? PDF_BYTES : PAGE_BYTES;
      response = await (options.fetchResource ?? fetchPublicWebResource)(
        options.url,
        {
          signal,
          maxBytes,
          allowedRedirectOrigins,
          ...(options.robots
            ? { headers: { "user-agent": options.robots.userAgent } }
            : {}),
        },
      );
      signal.throwIfAborted();
      const allowed = pdfResponse(response) ? maxBytes : PAGE_BYTES;
      if (response.body.byteLength > allowed)
        throw new WebReadError(
          "response_body_too_large",
          "Website response exceeded the safe read limit.",
          {
            attempts: [],
            failure: {
              stage: "request",
              limitBytes: allowed,
              transportCode: "ERR_RESPONSE_BODY_TOO_LARGE",
            },
          },
        );
    } catch (error) {
      if (isWebReadError(error))
        failure = webReadFailureDetails(error.diagnostics?.failure);
      attempts.push({
        method: "http",
        status: codeFor(error),
        ...(isWebReadError(error)
          ? { failure: error.diagnostics?.failure }
          : {}),
      });
      if (
        isWebReadError(error) &&
        [
          "blocked_url",
          "dns_not_found",
          "dns_unavailable",
          "tls_error",
          "response_headers_too_large",
          "response_body_too_large",
          "aborted",
        ].includes(error.code)
      )
        throw error;
      if (!options.render) throw error;
    }
    let needsBrowser = options.mode === "browser" || !response;
    if (response) {
      checkWebResult(options.url, response, allowedRedirectOrigins);
      finalUrl = response.url;
      redirects.push(...(response.redirects ?? []));
      if (finalUrl !== options.url && (await refused(finalUrl))) {
        attempts.push({ method: "http", status: "robots_disallowed" });
        return result("error", ROBOTS_REFUSAL);
      }
      const mime = response.headers["content-type"] ?? "";
      const pdf = options.readDocument && pdfResponse(response);
      const raw = pdf ? "" : new TextDecoder().decode(response.body);
      const html =
        /html/iu.test(mime) || /^\s*(?:<!doctype html|<html)/iu.test(raw);
      if (response.status >= 200 && response.status < 300) {
        if (html) {
          evidence = extractWebEvidence(raw, finalUrl);
          text = cleanHtml(raw);
          source = raw;
          title = titleOf(raw);
          needsBrowser ||= isShell(raw, text) || isChallenge(text);
        } else {
          if (!pdf && isPlainText(mime)) {
            text = raw.replace(/\r\n?/gu, "\n").trim();
          } else if (options.readDocument) {
            const doc = await options.readDocument({
              body: response.body,
              contentType: pdf ? "application/pdf" : mime,
              url: finalUrl,
            });
            signal.throwIfAborted();
            if (pdf) needsBrowser = false;
            text = doc.text;
            title = doc.title ?? null;
          } else
            return result("error", {
              code: "unsupported_content",
              message: `Website returned ${mime || "an unknown content type"}, which needs a document reader.`,
            });
        }
        attempts.push({
          method: "http",
          status: text ? "extracted" : "empty",
          httpStatus: response.status,
          extractedChars: text.length,
        });
      } else {
        attempts.push({
          method: "http",
          status: "http_error",
          httpStatus: response.status,
        });
        if (![401, 403, 429, 503].includes(response.status))
          return result("error", {
            code: "http_error",
            message: `Website returned HTTP ${response.status}.`,
          });
        needsBrowser = true;
      }
    }
    if (needsBrowser) {
      if (!options.render)
        return result(text ? "partial" : "error", {
          code: "rendering_required",
          message:
            "Static HTML was incomplete. Browser rendering is required; this is not evidence that the site has no information.",
        });
      try {
        method = "browser";
        if (await refused(finalUrl)) {
          attempts.push({ method: "browser", status: "robots_disallowed" });
          return result("error", ROBOTS_REFUSAL);
        }
        const rendered = await options.render(finalUrl, {
          signal,
          allowedRedirectOrigins,
        });
        checkWebResult(finalUrl, rendered, allowedRedirectOrigins);
        finalUrl = rendered.url;
        validatePublicWebUrl(finalUrl);
        // A page that navigated itself somewhere the rules refuse is not kept.
        if (await refused(finalUrl)) {
          text = "";
          title = null;
          attempts.push({ method: "browser", status: "robots_disallowed" });
          return result("error", ROBOTS_REFUSAL);
        }
        redirects.push(...(rendered.redirects ?? []));
        const previous = { text, title, evidence, source };
        evidence = extractWebEvidence(rendered.html, finalUrl);
        if (rendered.settled === false)
          limitations.push(
            "Browser content did not reach the readability threshold before the wait limit.",
          );
        text = rendered.text?.trim() ?? cleanHtml(rendered.html);
        source = rendered.html;
        title = titleOf(rendered.html) ?? title;
        attempts.push({
          method: "browser",
          ...(rendered.resourceFailures?.length
            ? { resourceFailures: rendered.resourceFailures }
            : {}),
          status: text ? "extracted" : "empty",
          httpStatus: rendered.status,
          extractedChars: text.length,
        });
        const renderingFailure = (
          error: NonNullable<WebReadResult["error"]>,
        ) => {
          if (previous.text && !isChallenge(previous.text)) {
            text = previous.text;
            title = previous.title;
            evidence = previous.evidence;
            source = previous.source;
            return result("partial", error);
          }
          return result("error", error);
        };
        if (rendered.status === 401)
          return renderingFailure({
            code: "authentication_required",
            message: "This page requires sign-in.",
          });
        if ([403, 429].includes(rendered.status) || isChallenge(text))
          return renderingFailure({
            code: "access_blocked",
            message:
              "The website blocked automated access or presented a verification challenge.",
          });
        if (rendered.status >= 400)
          return renderingFailure({
            code: "http_error",
            message: `Website returned HTTP ${rendered.status}.`,
          });
        if (
          !text ||
          /^(?:loading[.\s]*|please wait[.\s]*)$/iu.test(text) ||
          /(?:enable|requires?)\s+javascript/iu.test(text)
        )
          return renderingFailure({
            code: "rendering_incomplete",
            message:
              "The page still provided no usable text after browser rendering.",
          });
        if (rendered.settled === false)
          return result("partial", {
            code: "rendering_incomplete",
            message:
              "Some content was extracted, but the application did not reach the readability threshold. Do not treat it as complete.",
          });
      } catch (error) {
        if (isWebReadError(error))
          failure = webReadFailureDetails(error.diagnostics?.failure);
        attempts.push({
          method: "browser",
          status: codeFor(error),
          ...(isWebReadError(error)
            ? { failure: error.diagnostics?.failure }
            : {}),
        });
        return result(text ? "partial" : "error", {
          code: codeFor(error),
          message: messageFor(error),
        });
      }
    }
    return text
      ? result("ok")
      : result("error", {
          code: "no_readable_content",
          message: "The page returned no readable text.",
        });
  } catch (error) {
    if (isWebReadError(error))
      failure = webReadFailureDetails(error.diagnostics?.failure);
    return result("error", {
      code: codeFor(error),
      message: messageFor(error),
    });
  }
};

export { webpageMarkdown } from "./markdown";
export { readWebsite } from "./website";

export {
  createWebsiteReaderClient,
  parseWebsiteServiceResult,
  type WebsiteServiceResult,
} from "./remote";

export { createWebpageReaderClient } from "./remote";
export { mapWebsite } from "./map";
export {
  createRobotsPolicy,
  parseRobots,
  robotsAllows,
  robotsProductToken,
} from "./robots";
export type { RobotsRules, WebRobotsPolicy } from "./robots";
export type { MapWebsiteOptions, MapWebsiteResult } from "./map";
export { extractWebpage } from "./extract";
export type {
  ExtractWebpageOptions,
  ExtractWebpageResult,
  WebExtractor,
} from "./extract";
