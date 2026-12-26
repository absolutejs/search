import type { BrowserContext, Page, Request, Response } from "playwright-core";
import {
  checkWebResult,
  fetchPublicWebResource,
  validatePublicWebUrl,
  webRedirectGuard,
  WebReadError,
  webTransportFailure,
  type WebRedirect,
  type WebRedirectOrigins,
} from "./transport";

/** One response a page was given, exactly as it was served. */
export type PublicBrowserResponse = {
  body: Uint8Array;
  contentType: string;
  /** Playwright's resource type: "document", "stylesheet", "image" ... */
  resourceType: string;
  /** The address the page asked for, before any redirect. */
  url: string;
};
export type PublicBrowserGuardOptions = {
  fetchResource?: typeof fetchPublicWebResource;
  /** Every byte the context may load, across all its pages. */
  maxBytes: number;
  maxRequests: number;
  maxResponseBytes: number;
  /** Given each successful response, to keep a page's files as served. */
  onResponse?: (response: PublicBrowserResponse) => void;
  signal: AbortSignal;
};
export type PublicBrowserGuard = {
  /** Open a page, following its redirects one checked hop at a time. Use it
   * instead of `page.goto`, which would answer with the first hop. */
  goto: (
    page: Page,
    url: string,
    options?: Parameters<Page["goto"]>[1],
  ) => Promise<Response | null>;
};
type ContextGuardOptions = PublicBrowserGuardOptions & {
  allowedRedirectOrigins?: WebRedirectOrigins;
  /** The page's own address, to tell its origin from others in strict mode. */
  currentUrl?: () => string;
  onFailure?: (failure: WebReadError, navigation: boolean) => Promise<void>;
  onNavigation?: (status: number) => void;
  onRedirect?: (hop: WebRedirect) => void;
  skipTypes?: readonly string[];
};

const MAX_REDIRECTS = 5;
const MAX_REQUEST_BODY = 100_000;
const REDIRECTS = [301, 302, 303, 307, 308];
const FORWARDED = ["accept", "content-type", "origin", "user-agent"];
// A page can't read these responses' bytes, so where they came from changes
// nothing about what it is allowed to see.
const OPAQUE_TYPES = ["font", "image", "media", "script", "stylesheet"];

export const tooManyRedirects = () =>
  new WebReadError("redirect_limit", "Invalid or excessive redirect chain.");

/** A popup's first request has no frame yet; it is still a page of its own. */
const pageOf = (request: Request) => {
  try {
    const frame = request.frame();
    return { main: frame.parentFrame() === null, page: frame.page() };
  } catch {
    return { main: true, page: undefined };
  }
};

const refreshTo = (href: string) =>
  '<meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=' +
  href.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;") +
  '">';

/** Answer every request of a context through the pinned public transport.
 *
 * Chromium must never be handed a network redirect: it follows one by itself,
 * and its route handler only ever sees the first request of the chain. */
export const guardContext = async (
  context: BrowserContext,
  options: ContextGuardOptions,
): Promise<PublicBrowserGuard> => {
  const { allowedRedirectOrigins, signal } = options;
  const anyPublic = allowedRedirectOrigins === "public";
  const guard = webRedirectGuard(allowedRedirectOrigins);
  const fetchResource = options.fetchResource ?? fetchPublicWebResource;
  // Pages being opened by `goto`, and where their last answer sent them.
  const opening = new Map<Page, { next?: string }>();
  let requests = 0;
  let bytes = 0;

  await context.routeWebSocket("**/*", (socket) => socket.close());
  await context.route("**/*", async (route) => {
    const request = route.request();
    const type = request.resourceType();
    const navigation = request.isNavigationRequest();
    const { main, page } = pageOf(request);
    const topLevel = navigation && main;
    try {
      if (
        ++requests > options.maxRequests ||
        bytes > options.maxBytes ||
        options.skipTypes?.includes(type)
      )
        return await route.abort();
      const target = request.url();
      validatePublicWebUrl(target);
      const from = options.currentUrl?.() ?? target;
      const foreign = new URL(from).origin !== new URL(target).origin;
      if (foreign && !anyPublic) guard(from, target, request.method(), 307);
      let body = request.postData() ?? undefined;
      if (body && body.length > MAX_REQUEST_BODY) return await route.abort();
      const original = request.headers();
      const headers: Record<string, string> = {};
      if (!foreign || anyPublic)
        for (const key of anyPublic ? [...FORWARDED, "referer"] : FORWARDED)
          if (original[key]) headers[key] = original[key];
      let current = target;
      let method = request.method();
      let crossed = false;
      for (let hop = 0; ; hop++) {
        const response = await fetchResource(current, {
          signal,
          maxBytes: options.maxResponseBytes,
          method,
          body,
          headers,
          redirect: "manual",
          allowedRedirectOrigins,
        });
        bytes += response.body.byteLength;
        checkWebResult(current, response, allowedRedirectOrigins);
        if (new URL(response.url).origin !== new URL(current).origin)
          throw new WebReadError("blocked_url", "Expected a manual response.");
        const { location } = response.headers;
        const redirected = REDIRECTS.includes(response.status);
        if (!redirected || (anyPublic && !location)) {
          const shared = response.headers["access-control-allow-origin"];
          // The page would read another origin's bytes as its own address's.
          if (
            crossed &&
            !OPAQUE_TYPES.includes(type) &&
            shared !== "*" &&
            (!original.origin || shared !== original.origin)
          )
            throw new WebReadError(
              "blocked_url",
              "Cross-origin subresource redirect.",
            );
          if (topLevel) options.onNavigation?.(response.status);
          if (response.status >= 200 && response.status < 300)
            options.onResponse?.({
              body: response.body,
              contentType: response.headers["content-type"] ?? "",
              resourceType: type,
              url: target,
            });
          await route.fulfill({
            status: response.status,
            headers: response.headers,
            body: Buffer.from(response.body),
          });
          return;
        }
        if (!location || hop >= MAX_REDIRECTS || bytes > options.maxBytes)
          throw tooManyRedirects();
        const plan = guard(current, location, method, response.status, hop + 1);
        if (navigation) {
          if (topLevel)
            options.onRedirect?.({
              from: current,
              to: plan.next.href,
              kind: "http",
              status: response.status,
            });
          // `goto` opens the next address itself. A navigation the page
          // started gets a local document that asks for it, so the next hop
          // comes back through this handler.
          const pending = topLevel && page ? opening.get(page) : undefined;
          if (pending) pending.next = plan.next.href;
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: pending ? "<!doctype html>" : refreshTo(plan.next.href),
          });
          return;
        }
        // Fulfilling a different origin's bytes under the original URL would
        // change the resource's browser security context.
        if (plan.crossed && !anyPublic)
          throw new WebReadError(
            "blocked_url",
            "Cross-origin subresource redirect.",
          );
        crossed ||= plan.crossed;
        if (plan.dropBodyHeaders) delete headers["content-type"];
        current = plan.next.href;
        body = undefined;
        method = plan.method;
      }
    } catch (error) {
      // Told first: aborting is what makes the page's own `goto` reject.
      await options.onFailure?.(webTransportFailure(error, "request"), topLevel);
      await route.abort().catch(() => {});
    }
  });

  return {
    goto: async (page, url, gotoOptions) => {
      const pending: { next?: string } = {};
      opening.set(page, pending);
      try {
        let destination = url;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          pending.next = undefined;
          const response = await page.goto(destination, gotoOptions);
          if (!pending.next) return response;
          destination = pending.next;
        }
        throw tooManyRedirects();
      } finally {
        opening.delete(page);
      }
    },
  };
};

/** Let a browser context browse the public web, and nothing else.
 *
 * Every request, whatever the page asks for and wherever it is redirected, is
 * sent by this process through the pinned public transport: private, loopback
 * and metadata addresses are refused on every hop, and Chromium opens no
 * connection of its own. WebSockets are closed. Create the context with
 * `serviceWorkers: "block"`, guard it before opening a page, and open pages
 * with the returned `goto`. */
export const guardPublicBrowserContext = (
  context: BrowserContext,
  options: PublicBrowserGuardOptions,
) => guardContext(context, { ...options, allowedRedirectOrigins: "public" });
