import {
  recordSearchFailure,
  recordSearchProblem,
  recordSearchSuccess,
} from "../healthLog";
import { chromium, type Browser } from "playwright-core";
import {
  webRedirectGuard,
  checkWebResult,
  fetchPublicWebResource,
  validatePublicWebUrl,
  WebReadError,
  isWebReadError,
  webTransportFailure,
  type WebReadFailureDetails,
} from "./transport";
import type { WebRedirect } from "./transport";
import type { WebRenderer } from "./index";
/** Fresh contexts share a browser, never cookies; all HTTP traffic uses pinned public DNS. */
export const createPlaywrightWebRenderer = (
  options: {
    /** Run Chromium with its own sandbox. Off by default, as in Playwright:
     *  in a container it needs a seccomp profile that allows user
     *  namespaces. Turn it on where the host provides one. */
    chromiumSandbox?: boolean;
    executablePath?: string;
    fetchResource?: typeof fetchPublicWebResource;
    /** The user agent the browser declares, for a reader that obeys
     *  robots.txt under its own name (createRobotsPolicy). */
    userAgent?: string;
  } = {},
) => {
  let browser: Browser | undefined;
  let launching: Promise<Browser> | undefined;
  const launch = async () => {
    if (browser?.isConnected()) return browser;
    launching ??= chromium.launch({
      chromiumSandbox: options.chromiumSandbox ?? false,
      headless: true,
      executablePath: options.executablePath,
      args: ["--disable-dev-shm-usage"],
    });
    try {
      browser = await launching;
      recordSearchSuccess("renderer", "launch");
      return browser;
    } catch (error) {
      recordSearchFailure("renderer", "launch", error);
      throw error;
    } finally {
      launching = undefined;
    }
  };
  const renderOnce: WebRenderer = async (
    url,
    { signal, allowedRedirectOrigins },
  ) => {
    const guard = webRedirectGuard(allowedRedirectOrigins);
    validatePublicWebUrl(url);
    signal.throwIfAborted();
    const instance = await launch();
    const context = await instance.newContext({
      serviceWorkers: "block",
      offline: true,
      acceptDownloads: false,
      ...(options.userAgent ? { userAgent: options.userAgent } : {}),
    });
    const abort = () => {
      void context.close().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    const redirects: WebRedirect[] = [];
    let pendingLocation: string | undefined;
    let loading = true;
    let lastStatus = 200;
    let navigationFailure: WebReadError | undefined;
    const resourceFailures: WebReadFailureDetails[] = [];
    let count = 0,
      bytes = 0;
    try {
      let previousUrl = url;
      await context.routeWebSocket("**/*", (socket) => socket.close());
      await context.route("**/*", async (route) => {
        const request = route.request();
        const navigation =
          request.isNavigationRequest() &&
          request.frame() === context.pages()[0]?.mainFrame();
        try {
          if (
            ++count > 80 ||
            bytes > 20_000_000 ||
            ["image", "media", "font"].includes(request.resourceType())
          )
            return await route.abort();
          const target = request.url();
          validatePublicWebUrl(target);
          const crossed =
            new URL(previousUrl).origin !== new URL(target).origin;
          if (crossed) guard(previousUrl, target, request.method(), 307);
          const body = request.postData() ?? undefined;
          if (body && body.length > 100_000) return await route.abort();
          const original = request.headers();
          const headers: Record<string, string> = {};
          if (!crossed)
            for (const key of [
              "accept",
              "content-type",
              "origin",
              "user-agent",
            ])
              if (original[key]) headers[key] = original[key];
          let current = target;
          let method = request.method();
          let payload = body;
          // Chromium must never follow a network Location itself. Its route
          // handler only receives the first request in a native redirect chain.
          for (let hop = 0; ; hop++) {
            const response = await (
              options.fetchResource ?? fetchPublicWebResource
            )(current, {
              signal,
              maxBytes: 5_000_000,
              method,
              body: payload,
              headers,
              redirect: "manual",
              allowedRedirectOrigins,
            });
            bytes += response.body.byteLength;
            checkWebResult(current, response, allowedRedirectOrigins);
            if (new URL(response.url).origin !== new URL(current).origin)
              throw new WebReadError(
                "blocked_url",
                "Expected a manual response.",
              );
            if (![301, 302, 303, 307, 308].includes(response.status)) {
              if (navigation) lastStatus = response.status;
              await route.fulfill({
                status: response.status,
                headers: response.headers,
                body: Buffer.from(response.body),
              });
              return;
            }
            if (
              !response.headers.location ||
              hop >= 5 ||
              redirects.length >= 5 ||
              bytes > 20_000_000
            )
              throw new WebReadError(
                "redirect_limit",
                "Invalid or excessive redirect chain.",
              );
            const plan = guard(
              current,
              response.headers.location,
              method,
              response.status,
              hop + 1,
            );
            if (navigation) {
              redirects.push({
                from: current,
                to: plan.next.href,
                kind: "http",
                status: response.status,
              });
              // During initial load the caller drives the next top-level URL.
              // A later client navigation gets an inert local refresh document.
              if (loading) pendingLocation = plan.next.href;
              const escaped = plan.next.href
                .replaceAll("&", "&amp;")
                .replaceAll('"', "&quot;")
                .replaceAll("<", "&lt;");
              await route.fulfill({
                status: 200,
                contentType: "text/html",
                body: loading
                  ? "<!doctype html>"
                  : '<meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=' +
                    escaped +
                    '">',
              });
              return;
            }
            // Fulfilling a different origin's bytes under the original URL
            // would change the resource's browser security context.
            if (plan.crossed)
              throw new WebReadError(
                "blocked_url",
                "Cross-origin subresource redirect.",
              );
            if (plan.dropBodyHeaders) delete headers["content-type"];
            current = plan.next.href;
            payload = undefined;
            method = plan.method;
          }
        } catch (error) {
          const failure = webTransportFailure(error, "request");
          if (navigation) {
            navigationFailure ??= failure;
            await route.abort().catch(() => {});
            await context.close().catch(() => {});
            return;
          } else if (
            failure.diagnostics?.failure &&
            resourceFailures.length < 8
          )
            resourceFailures.push(failure.diagnostics.failure);
          await route.abort().catch(() => {});
        }
      });
      const page = await context.newPage();
      page.on("framenavigated", (frame) => {
        if (frame !== page.mainFrame() || !/^https?:/u.test(frame.url()))
          return;
        const next = frame.url();
        if (next !== previousUrl && !redirects.some((hop) => hop.to === next))
          redirects.push({ from: previousUrl, to: next, kind: "client" });
        previousUrl = next;
      });
      let destination = url;
      do {
        pendingLocation = undefined;
        await page
          .goto(destination, {
            waitUntil: "domcontentloaded",
            timeout: 25000,
          })
          .catch((error) => {
            if (navigationFailure) throw navigationFailure;
            if (error instanceof Error && error.name === "TimeoutError")
              throw new WebReadError(
                "renderer_timeout",
                "Browser navigation timed out",
                { attempts: [], failure: { stage: "navigation" } },
              );
            throw error;
          });
        if (pendingLocation) destination = pendingLocation;
      } while (pendingLocation);
      loading = false;
      const settled = await page
        .waitForFunction(
          () => {
            const root = document.querySelector(
              "#root,#app,#__next,app-root,[ng-version]",
            );
            const rootText = root?.textContent?.trim() ?? "";
            return (
              document.body.innerText.trim().length > 100 &&
              (!root ||
                (rootText.length > 20 &&
                  !/^(loading|please wait)/i.test(rootText)))
            );
          },
          undefined,
          { timeout: 8000 },
        )
        .then(
          () => true,
          () => false,
        );
      // Allow hydration and async content to settle after the first readable frame.
      await page.waitForTimeout(1200);
      // Bounded scrolling exposes common lazy-loaded sections without clicking actions.
      for (let step = 0; step < 3; step++) {
        await page.evaluate(() => window.scrollBy(0, window.innerHeight));
        await page.waitForTimeout(350);
      }
      await page.evaluate(() => {
        document.querySelectorAll("details").forEach((element) => {
          element.open = true;
        });
        window.scrollTo(0, 0);
      });
      signal.throwIfAborted();
      if (navigationFailure) throw navigationFailure;
      const html = await page.content();
      if (html.length > 5_000_000)
        throw new WebReadError(
          "too_large",
          "Rendered page exceeded the content limit.",
        );
      checkWebResult(
        url,
        { url: page.url(), redirects },
        allowedRedirectOrigins,
      );
      return {
        html,
        resourceFailures,
        redirects,
        settled,
        text: await page.locator("body").innerText(),
        url: page.url(),
        status: lastStatus,
      };
    } catch (error) {
      throw navigationFailure ?? error;
    } finally {
      signal.removeEventListener("abort", abort);
      await context.close().catch(() => {});
    }
  };
  const render: WebRenderer = async (url, options) => {
    try {
      const rendered = await renderOnce(url, options);
      recordSearchSuccess("renderer", "render");
      return rendered;
    } catch (error) {
      const safeFailure = (failure: unknown) => {
        if (isWebReadError(failure)) return failure;
        if (options.signal.aborted)
          return webTransportFailure(options.signal.reason, "render");
        const code =
          failure instanceof Error &&
          /(?:browser|target|page|context).*(?:closed|disconnected|crashed)/iu.test(
            failure.message,
          )
            ? "renderer_disconnected"
            : "renderer_failed";
        return new WebReadError(code, `Browser rendering failed (${code}).`, {
          attempts: [],
          failure: { stage: "render" },
        });
      };
      if (options.signal.aborted || browser?.isConnected())
        throw safeFailure(error);
      // The browser went away under this render: recorded even when the one
      // retry below works, since every render in flight lost its page.
      recordSearchProblem("renderer", "browser", "down");
      // A crashed worker may be replaced once; the same total deadline still applies.
      return renderOnce(url, options).then(
        (rendered) => {
          recordSearchSuccess("renderer", "render");
          return rendered;
        },
        (failure) => {
          const safe = safeFailure(failure);
          if (!options.signal.aborted)
            recordSearchProblem("renderer", "render", "down");
          throw safe;
        },
      );
    }
  };
  return {
    render,
    ready: async () => {
      await launch();
    },
    close: async () => {
      await browser?.close();
      browser = undefined;
    },
  };
};
