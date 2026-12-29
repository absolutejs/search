// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/search", name: "withSearchCache" },
  { from: "@absolutejs/search/brave", name: "createBraveSearch" },
  { from: "@absolutejs/search/health", name: "createSearchHealthChecks" },
  { from: "@absolutejs/search/web", name: "createRobotsPolicy" },
  { from: "@absolutejs/search/web", name: "createWebpageReaderClient" },
  { from: "@absolutejs/search/web", name: "createWebsiteReaderClient" },
  { from: "@absolutejs/search/web", name: "mapWebsite" },
  { from: "@absolutejs/search/web", name: "readWebpage" },
  {
    from: "@absolutejs/search/web/playwright",
    name: "createPlaywrightWebRenderer",
  },
];
function inspect(input, { absent, unknown }) {
  function search({
    methods,
    text,
    object,
    endpoint,
    prod,
    warnings,
    limit,
    api,
    optionalText,
    call,
    pending,
    errors,
    secondary,
    secondCallback,
    range,
    get,
  }) {
    if (api === "createPlaywrightWebRenderer") {
      optionalText("executablePath");
      optionalText("userAgent");
      const sandbox = get("chromiumSandbox");
      if (sandbox === unknown) pending.add("chromiumSandbox");
      else if (sandbox !== absent && typeof sandbox !== "boolean")
        errors.add("Set chromiumSandbox to a boolean");
      else if (prod && sandbox !== true)
        warnings.add(
          "Enable Chromium sandboxing where supported and isolate the browser worker",
        );
      return;
    }
    if (call.from === "@absolutejs/search/web") {
      if (api === "readWebpage" || api === "mapWebsite") {
        endpoint("url");
        if (get("robots") !== absent) {
          methods("robots", "allows", "sitemaps");
          if (call.objectLiteral?.("robots")) text("robots.userAgent");
        } else if (prod)
          warnings.add("Pass a robots policy for automated public reads");
        if (get("signal") !== absent) object("signal");
        if (api === "readWebpage") {
          const mode = get("mode");
          if (mode === unknown) pending.add("read mode");
          else if (mode !== absent && mode !== "auto" && mode !== "browser")
            errors.add("Choose auto or browser read mode");
          if (mode === "browser" && get("render") === absent)
            warnings.add("Provide a browser renderer for browser mode");
        }
        const cap = api === "readWebpage" ? get("maxChars") : get("maxUrls");
        if (
          typeof cap === "number" &&
          (api === "readWebpage" ? cap < 1000 || cap > 100000 : cap > 5000)
        )
          warnings.add("Use a limit within the reader's supported range");
      } else if (api === "createRobotsPolicy") {
        const user = get("userAgent");
        if (typeof user === "string" && !/^[A-Za-z_-]/.test(user.trim()))
          errors.add("Begin userAgent with a robots product token");
        limit("cacheMs", 0);
      } else {
        endpoint("endpoint");
        limit("fallbackReserveMs", 0);
        const timeout = get("timeoutMs"),
          reserve = get("fallbackReserveMs");
        if (
          get("fallback") !== absent &&
          typeof reserve === "number" &&
          typeof timeout === "number" &&
          timeout <= reserve
        )
          errors.add("Reserve less time for fallback than the reader timeout");
      }
      if (get("allowedRedirectOrigins") !== absent) {
        const origins = call.members?.("allowedRedirectOrigins", "list");
        if (!origins) {
          if (get("allowedRedirectOrigins") === unknown)
            pending.add("redirect origins");
          else errors.add("Supply a list of allowed redirect origins");
        }
        for (const entry of origins ?? []) {
          const v = entry.literal("$self");
          if (v === unknown) pending.add("redirect origin");
          else
            try {
              if (
                typeof v !== "string" ||
                new URL(v).origin !== v ||
                !/^https?:/.test(v)
              )
                throw Error();
            } catch {
              errors.add(
                "Use exact redirect origins without credentials or paths",
              );
            }
        }
      }
      return;
    }
    if (api === "createSearchHealthChecks") {
      for (const key of ["warnShare", "quotaShare"]) {
        range(key, 1, 0);
        if (get(key) === unknown) pending.add(key);
        else if (get(key) !== absent && typeof get(key) !== "number")
          errors.add("Use a numeric share for " + key);
      }
    } else if (api === "withSearchCache") {
      pending.add("search provider");
      const scope = call.argumentLiteral?.(1, "scope");
      if (scope === unknown) pending.add("cache scope");
      else if (typeof scope !== "string" || !scope.trim())
        errors.add("Set a nonblank search cache scope for this tenant");
      secondary("capacity", 1);
      secondary("ttlMs", 0);
      secondary("emptyTtlMs", 0);
      secondCallback("now");
      if (call.argumentLiteral?.(1, "store") !== absent) {
        secondCallback("store.get", false);
        secondCallback("store.set", false);
      }
    } else {
      optionalText("apiVersion");
      for (const key of ["apiVersion", "apiKey"]) {
        const v = get(key);
        if (typeof v === "string" && /[\r\n]/.test(v))
          errors.add("Remove line breaks from the Brave " + key + " header");
      }
    }
  }
  search(input);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "search diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
