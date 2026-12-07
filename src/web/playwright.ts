import { chromium, type Browser } from "playwright-core";
import {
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
      return browser;
    } finally {
      launching = undefined;
    }
  };
  const renderOnce: WebRenderer = async (url, { signal }) => {
    validatePublicWebUrl(url);
    signal.throwIfAborted();
    const instance = await launch();
    const context = await instance.newContext({
      serviceWorkers: "block",
      acceptDownloads: false,
      ...(options.userAgent ? { userAgent: options.userAgent } : {}),
    });
    const abort = () => {
      void context.close().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    const redirects: WebRedirect[] = [];
    let navigationFailure: WebReadError | undefined;
    const resourceFailures: WebReadFailureDetails[] = [];
    let count = 0,
      bytes = 0;
    try {
      await context.routeWebSocket("**/*", (socket) => socket.close());
      await context.route("**/*", async (route) => {
        const request = route.request();
        try {
          if (
            ++count > 80 ||
            bytes > 20_000_000 ||
            ["image", "media", "font"].includes(request.resourceType())
          )
            return await route.abort();
          const body = request.postData() ?? undefined;
          if (body && body.length > 100_000) return await route.abort();
          const original = request.headers();
          const headers: Record<string, string> = {};
          for (const key of ["accept", "content-type", "origin", "user-agent"])
            if (original[key]) headers[key] = original[key];
          const response = await (
            options.fetchResource ?? fetchPublicWebResource
          )(request.url(), {
            signal,
            maxBytes: 5_000_000,
            method: request.method(),
            body,
            headers,
            redirect: "manual",
          });
          if (
            request.isNavigationRequest() &&
            request.frame() === context.pages()[0]?.mainFrame() &&
            [301, 302, 303, 307, 308].includes(response.status) &&
            response.headers.location
          ) {
            redirects.push({
              from: request.url(),
              to: new URL(response.headers.location, request.url()).href,
              kind: "http",
              status: response.status,
            });
          }
          bytes += response.body.byteLength;
          await route.fulfill({
            status: response.status,
            headers: response.headers,
            body: Buffer.from(response.body),
          });
        } catch (error) {
          const failure = webTransportFailure(error, "request");
          if (
            request.isNavigationRequest() &&
            request.frame() === context.pages()[0]?.mainFrame()
          )
            navigationFailure = failure;
          else if (failure.diagnostics?.failure && resourceFailures.length < 8)
            resourceFailures.push(failure.diagnostics.failure);
          await route.abort().catch(() => {});
        }
      });
      const page = await context.newPage();
      let previousUrl = url;
      page.on("framenavigated", (frame) => {
        if (frame !== page.mainFrame() || !/^https?:/u.test(frame.url()))
          return;
        const next = frame.url();
        if (next !== previousUrl && !redirects.some((hop) => hop.to === next))
          redirects.push({ from: previousUrl, to: next, kind: "client" });
        previousUrl = next;
      });
      const response = await page
        .goto(url, {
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
      const html = await page.content();
      if (html.length > 5_000_000)
        throw new WebReadError(
          "too_large",
          "Rendered page exceeded the content limit.",
        );
      return {
        html,
        resourceFailures,
        redirects,
        settled,
        text: await page.locator("body").innerText(),
        url: page.url(),
        status: response?.status() ?? 200,
      };
    } finally {
      signal.removeEventListener("abort", abort);
      await context.close().catch(() => {});
    }
  };
  const render: WebRenderer = async (url, options) => {
    try {
      return await renderOnce(url, options);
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
      // A crashed worker may be replaced once; the same total deadline still applies.
      return renderOnce(url, options).catch((failure) => {
        throw safeFailure(failure);
      });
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
