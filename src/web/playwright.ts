import {
  recordSearchFailure,
  recordSearchProblem,
  recordSearchSuccess,
} from "../healthLog";
import { chromium, type Browser } from "playwright-core";
import {
  webRedirectGuard,
  checkWebResult,
  validatePublicWebUrl,
  WebReadError,
  isWebReadError,
  webTransportFailure,
  type fetchPublicWebResource,
  type WebReadFailureDetails,
} from "./transport";
import { guardContext, tooManyRedirects } from "./browserGuard";
import type { WebRedirect } from "./transport";
import type { WebRenderer } from "./index";
export { guardPublicBrowserContext } from "./browserGuard";
export type {
  PublicBrowserGuard,
  PublicBrowserGuardOptions,
  PublicBrowserResponse,
} from "./browserGuard";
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
      // Only words are read. Without a graphics card a 3D background takes the
      // whole processor, and a page with one took five times as long.
      args: ["--disable-3d-apis", "--disable-dev-shm-usage"],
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
    webRedirectGuard(allowedRedirectOrigins);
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
    let lastStatus = 200;
    let navigationFailure: WebReadError | undefined;
    const resourceFailures: WebReadFailureDetails[] = [];
    try {
      let previousUrl = url;
      const guarded = await guardContext(context, {
        allowedRedirectOrigins,
        currentUrl: () => previousUrl,
        fetchResource: options.fetchResource,
        maxBytes: 20_000_000,
        maxRequests: 80,
        maxResponseBytes: 5_000_000,
        onFailure: async (failure, navigation) => {
          if (navigation) {
            navigationFailure ??= failure;
            await context.close().catch(() => {});
          } else if (
            failure.diagnostics?.failure &&
            resourceFailures.length < 8
          )
            resourceFailures.push(failure.diagnostics.failure);
        },
        onNavigation: (status) => {
          lastStatus = status;
        },
        onRedirect: (hop) => {
          if (redirects.length >= 5) throw tooManyRedirects();
          redirects.push(hop);
        },
        signal,
        skipTypes: ["image", "media", "font"],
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
      await guarded
        .goto(page, url, { waitUntil: "domcontentloaded", timeout: 25000 })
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
