/**
 * REST API router. Browser and app clients call these endpoints — they never load
 * bridge bundles or know what a bridge is internally.
 *
 * All bridge execution (fetching, parsing, rate-limiting) happens server-side.
 * The browser gets back clean JSON matching the @comical/contract models.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import {
  bridgeSeriesStatusSchema,
  CONTENT_RATING_ORDER,
  CURSOR_MAX_LENGTH,
  coverFormSchema,
  encodePageLayout,
  PAGE_LAYOUT_HEADER,
  parseBridgeImagePath,
  EXCLUDED_TAGS_KEY,
  isSecretSetting,
  MAX_CONTENT_RATING_KEY,
  parseLoginRequired,
  parseChallenge,
  challengeMessage,
  parseRateLimited,
  parseSeriesGone,
  readingDirectionSchema,
  retryAfterMs,
  thumbnailAspectSchema,
} from "@comical/contract";
import type {
  AssetRateLimit,
  BridgeInfo,
  Chapter,
  CommentsRequest,
  ContentRating,
  Cursor,
  FilterValue,
  ListRequest,
  SearchRequest,
  SeriesEntry,
  SettingValue,
} from "@comical/contract";
// Import from Node-free subpaths (not the `@comical/core` barrel, which registers the
// node:vm-backed default evaluator) so this router can also be bundled into non-Node hosts
// (e.g. comical-app's embedded runtime on Hermes). See @comical/core/index.ts.
import { BridgeSettingsError } from "@comical/core/errors";
import { ImageRequestRefusedError, resolveImageRequest, type ResolvedImageRequest } from "@comical/core/images";
import { processPageImage } from "@comical/core/page-images";
import { resolveLink } from "@comical/core/links";
import { assetBudgetFor } from "@comical/core/net/asset-budget";
import { DEFAULT_RATE_LIMIT, RateLimiter } from "@comical/core/net/rate-limiter";
import { redactSettingSecrets, redactSettingsForm, validateSettingsInput } from "@comical/core/settings";
import { entryKey, collectionItemId, LibraryBackupError, readLibraryBackup, type ChapterPageRef, type CollectionItemsQuery, type CollectionItemType, type Library, type LibraryBackupSources } from "@comical/library";
import { contentTypeFor, DIRECT_CHAPTER_ID, extFor, sanitizeSegment } from "@comical/downloads";
import type { BlobStore, DownloadChapterMeta, DownloadEngine, DownloadPageInput, Downloads, DownloadSeriesSnapshot, PageFetcher } from "@comical/downloads";
import { streamSSE } from "hono/streaming";
import type { ComicalRuntime, FavoritesImportItem } from "@comical/runtime";
import { trackerImportRequestSchema, trackerImportResolveRequestSchema } from "@comical/runtime";
import type { BridgeProvider } from "./bridge-provider.ts";
import type { RegistryProvider } from "./registry-provider.ts";
import { TagLabelCache } from "./tag-label-cache.ts";
import type { TrackerProvider } from "./tracker-provider.ts";
import type { SyncBackend } from "@comical/sync";
import { createSyncRoutes } from "./sync-routes.ts";
import { AbandonedError, InterceptQueue } from "./intercept-queue.ts";
export interface RouterOptions {
  /** CORS origin(s) allowed. Defaults to '*' for LAN use. */
  origin?: string;
  /**
   * Apply the CORS middleware (default true). Set false for in-process use (e.g. comical-app's
   * embedded runtime drives `router.fetch` directly): CORS is meaningless without a network origin,
   * and Hono's post-response header tweak re-wraps the Response via `new Response(res.body, …)` —
   * where `res.body` (a ReadableStream) is `null` under React Native, silently emptying the body.
   */
  cors?: boolean;
  /** Optional bearer token for simple auth. */
  token?: string;
  /** Registry manager — enables M4 registry endpoints. `RegistryManager` satisfies `RegistryProvider`. */
  registry?: RegistryProvider;
  /** Local library service — enables the optional `/library` tracking endpoints when provided. */
  library?: Library;
  /** Runtime orchestration layer — required alongside `library` for read-sync and richer series collection. */
  runtime?: ComicalRuntime;
  /**
   * Cover byte cache for library entries — with it (alongside `library`), the host captures each
   * entry's cover image into `blobs` (fetched through `fetchPage`, the same seam the download
   * engine uses, so `/img-proxy` referer rules are reused) and serves it back at
   * `/library/collected/series/:b/:s/cover`; the offline details fallback then points `thumbnailUrl` at that
   * route, making covers render with the source unreachable.
   */
  covers?: { blobs: BlobStore; fetchPage: PageFetcher };
  /** Downloads service — enables the optional `/downloads` offline-manifest endpoints when provided. */
  downloads?: Downloads;
  /**
   * Download engine — when provided alongside `downloads`, the HOST owns the bytes: enqueue may omit
   * `pages` (the router resolves them via the bridge) and kicks the drain, pause/resume/delete
   * delegate to the engine (deletes unlink blobs host-side), and the `/downloads/.../file` +
   * `/downloads/events` routes mount. Without it the routes stay manifest-only (a CLIENT fetches
   * bytes and reports back) — the embedded/manifest-only mode.
   */
  downloadEngine?: DownloadEngine;
  /** Tracker manager — enables `/trackers` endpoints when provided. `TrackerManager` satisfies `TrackerProvider`. */
  trackers?: TrackerProvider;
  /**
   * Overrides every `oauth-callback` tracker's own `exchange.redirectUri` — the `redirect_uri` of
   * both the authorize request and the code exchange, which must be the ONE URL the provider has
   * registered for the client id. A tracker declares it beside its client id; this is for a host
   * that registered its own. Wherever it points, the page there hands the code back to the client
   * that started the round trip, which finishes by calling `GET /oauth/callback` on this router.
   */
  oauthRedirectUrl?: string;
  /**
   * User-Agent sent by `/img-proxy`'s upstream fetch. Passed in by the caller (rather than imported
   * from a specific host adapter here) so this file stays free of Node-specific deps — comical-app's
   * embedded runtime reuses `createRouter` in-process and must not pull in `@comical/host-bun`.
   * Omit to send no explicit UA (the fetch implementation's own default).
   */
  userAgent?: string;
  /** A sync hub — mounts `/sync/push` and `/sync/pull` (see `createSyncRoutes`) when provided. */
  sync?: SyncBackend;
  /** The `fetch` routed images go out through (default: the runtime's; see `HostOptions.fetch`). */
  fetch?: typeof fetch;
}

// ── OAuth callback state ──────────────────────────────────────────────────────

interface PendingOAuth {
  trackerId: string;
  settingKey: string;
  clientId: string;
  clientSecret?: string;
  codeVerifier: string;
  /** Sent again on the exchange: a provider rejects a code whose redirect_uri it doesn't recognize. */
  redirectUri: string;
  exchangeUrl: string;
  refreshUrl?: string;
  expiresAt: number;
}
const pendingOAuth = new Map<string, PendingOAuth>();

/**
 * A client's `returnTo` tag goes on the front of the `state` the provider echoes, so the page at
 * the redirect URL can tell which client is waiting for the code. What the tags mean is between
 * the client and that page; the router only keeps them unambiguous (`tag:nonce`).
 */
const OAUTH_RETURN_TO = /^[a-z][a-z0-9-]{0,15}$/;

type Bindings = Record<string, never>;
type Vars = { manager: BridgeProvider };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createRouter(manager: BridgeProvider, opts: RouterOptions = {}): Hono<any> {
  const app = new Hono<{ Bindings: Bindings; Variables: Vars }>();

  // Shared id→label memory so the host can fold tag names back into id-only responses (e.g.
  // `excludedTags`). Warms once for every client of this server. See TagLabelCache.
  const tagLabels = new TagLabelCache();

  if (opts.cors !== false) app.use("*", cors({
    origin: opts.origin ?? "*",
    allowMethods: ["GET", "PUT", "POST", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    maxAge: 3600,
  }));

  if (opts.token) {
    const guard = async (c: { req: { header: (k: string) => string | undefined }; json: (b: unknown, s?: number) => Response }, next: () => Promise<void>) => {
      const auth = c.req.header("authorization") ?? "";
      const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (provided !== opts.token) return c.json({ error: "unauthorized" }, 401);
      await next();
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use("/bridges/*", guard as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use("/library/*", guard as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use("/trackers/*", guard as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use("/downloads/*", guard as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use("/sync/*", guard as any);
  }

  app.use("*", async (c, next) => {
    c.set("manager", manager);
    await next();
  });

  // ── Health ──────────────────────────────────────────────────────────────────

  app.get("/health", (c) => c.json({ ok: true }));

  if (opts.sync) app.route("/sync", createSyncRoutes(opts.sync));

  // ── Test sprite sheet ────────────────────────────────────────────────────────
  // A local SVG sprite sheet used by the test-sprites bridge to verify CSS sprite
  // thumbnail rendering without any external CDN dependency.
  app.get("/test-sprite.svg", (c) => {
    const W = 200, H = 289, N = 20;
    let cells = "";
    for (let i = 0; i < N; i++) {
      const hue = Math.round((i * 360) / N);
      const x = i * W;
      cells +=
        `<rect x="${x}" y="0" width="${W}" height="${H}" fill="hsl(${hue},70%,55%)"/>` +
        `<text x="${x + W / 2}" y="${H / 2 + 22}" font-size="80" text-anchor="middle" fill="white" ` +
        `font-family="sans-serif" font-weight="bold">${i + 1}</text>`;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${N * W}" height="${H}">${cells}</svg>`;
    return new Response(svg, {
      headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*" },
    });
  });

  // Variable-size companion sheet for the test-sprites bridge: a horizontal strip of
  // differently-proportioned tiles (mixed aspect ratios). Geometry MUST match the test-sprites
  // bridge's sheet: tile i width cycles 120/160/200/240/280, height cycles
  // 300/250/200/150, top-aligned in a strip whose natural height is the tallest tile (300).
  app.get("/test-sprite-var.svg", (c) => {
    const N = 20, SHEET_H = 300;
    let x = 0, cells = "";
    for (let i = 0; i < N; i++) {
      const w = 120 + (i % 5) * 40;
      const h = SHEET_H - (i % 4) * 50;
      const hue = Math.round((i * 360) / N);
      cells +=
        `<rect x="${x}" y="0" width="${w}" height="${h}" fill="hsl(${hue},70%,55%)"/>` +
        `<text x="${x + w / 2}" y="${h / 2 + 18}" font-size="${Math.round(Math.min(w, h) * 0.42)}" ` +
        `text-anchor="middle" fill="white" font-family="sans-serif" font-weight="bold">${21 + i}</text>`;
      x += w;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${x}" height="${SHEET_H}">${cells}</svg>`;
    return new Response(svg, {
      headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*" },
    });
  });

  // ── Image proxy ─────────────────────────────────────────────────────────────
  // Bridges emit server-relative `/img-proxy?url=…` URLs so a client never fetches a source's CDN
  // asset directly (avoids ad-blocker / content-filter interference, and lets an upstream-required
  // Referer be attached). This host hardcodes no source's hostnames: the allowlist is derived
  // entirely from the loaded bridges' `info.assetProxy` declarations, so which hosts may be proxied
  // (and with what Referer) is the bridges' data, not this router's.

  /** A matched allowlist host → the Referer to send upstream for it (undefined = send none), and
   *  the declaring bridge with its optional image budget (`info.assetRateLimit`). */
  interface ProxyRule {
    host: string;
    referer: string | undefined;
    bridgeId: string;
    assetRateLimit: AssetRateLimit | undefined;
  }
  // Derived allowlist, memoized briefly: a series page can resolve dozens of thumbnails at once, and
  // the installed-bridge set changes rarely. A stale window only delays a just-installed bridge's
  // images by a few seconds (they retry); never a correctness issue.
  // The same listing feeds the image route, which reads a bridge's `images` without loading it.
  const PROXY_RULES_TTL_MS = 5000;
  let listingCache: { at: number; infos: Map<string, BridgeInfo>; rules: ProxyRule[] } | null = null;
  const listing = async (): Promise<{ infos: Map<string, BridgeInfo>; rules: ProxyRule[] }> => {
    const now = Date.now();
    if (listingCache && now - listingCache.at < PROXY_RULES_TTL_MS) return listingCache;
    const infos = new Map<string, BridgeInfo>();
    const rules: ProxyRule[] = [];
    try {
      for (const b of await manager.list()) {
        infos.set(b.info.id, b.info);
        const ap = b.info.assetProxy;
        if (!ap) continue;
        for (const host of ap.hosts) {
          rules.push({ host: host.toLowerCase(), referer: ap.referer, bridgeId: b.info.id, assetRateLimit: b.info.assetRateLimit });
        }
      }
    } catch {
      // A listing failure must not 500 image loads — fall back to an empty (deny-all) allowlist.
    }
    listingCache = { at: now, infos, rules };
    return listingCache;
  };
  const proxyRules = async (): Promise<ProxyRule[]> => (await listing()).rules;

  /** Match an absolute target URL against the derived allowlist. Returns the rule (for its Referer)
   *  or null → 403. Enforces http(s) and matches a host exactly or as a parent domain. */
  const matchProxyRule = (target: string, rules: ProxyRule[]): ProxyRule | null => {
    let host: string;
    try {
      const u = new URL(target);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      host = u.hostname.toLowerCase();
    } catch {
      return null;
    }
    return rules.find((r) => host === r.host || host.endsWith(`.${r.host}`)) ?? null;
  };

  /** Fetch `target` with `extra` headers (over the host's User-Agent) and return its bytes. Buffers the body rather than
   *  piping `r.body`: this router is also reused in-process by the on-device runtime
   *  (`@comical/host-rn`), where the RN fetch exposes no streaming `body` and `new Response(r.body,…)`
   *  would be silently empty. Reading bytes works on every host. Only a success is cacheable: a
   *  client's retry re-requests the same `/img-proxy?url=…`, so a cached 404/503 would answer every
   *  retry without ever reaching upstream again. */
  const proxyFetch = async (target: string, extra: Record<string, string>, limiter?: RateLimiter): Promise<Response> => {
    const release = limiter ? await limiter.acquire() : undefined;
    try {
      const headers = new Headers();
      if (opts.userAgent) headers.set("User-Agent", opts.userAgent);
      for (const [k, v] of Object.entries(extra)) headers.set(k, v);
      const r = await (opts.fetch ?? fetch)(target, { headers });
      if (r.headers.get("cf-mitigated")?.toLowerCase() === "challenge") return imageChallenge(target, headers.get("User-Agent"));
      const bytes = await r.arrayBuffer();
      const out: Record<string, string> = {
        "Content-Type": r.headers.get("Content-Type") ?? "image/webp",
        "Cache-Control": r.ok ? "max-age=86400" : "no-store",
      };
      // Pass a "slow down" through so the client (and the download engine) can back off — and hold
      // this bridge's proxied images until it passes.
      const retryAfter = r.headers.get("Retry-After");
      if (retryAfter) out["Retry-After"] = retryAfter;
      if (limiter && (r.status === 429 || r.status === 503)) {
        const wait = retryAfterMs(retryAfter ? { "retry-after": retryAfter } : undefined);
        if (wait !== undefined || r.status === 429) limiter.pauseUntil(Date.now() + (wait ?? 10_000));
      }
      return new Response(bytes, { status: r.status, headers: out });
    } catch {
      return new Response("upstream error", { status: 502, headers: { "Cache-Control": "no-store" } });
    } finally {
      release?.();
    }
  };

  /**
   * A page marked `Page.process`, fetched and put to its bridge: the image, or the bytes the bridge
   * answered with, plus its layout in `PAGE_LAYOUT_HEADER`. Never redirected (the bytes have to
   * pass through here) and never cached by a shared cache, since the answer can depend on the
   * response that carried the bytes.
   */
  const processedImage = async (
    info: BridgeInfo,
    url: string,
    req: ResolvedImageRequest,
    context: Record<string, string>,
    limiter: RateLimiter | undefined,
    load: () => Promise<Parameters<typeof processPageImage>[0]["bridge"]>,
  ): Promise<Response> => {
    const release = limiter ? await limiter.acquire() : undefined;
    let r: Response;
    let bytes: Uint8Array;
    try {
      const headers = new Headers();
      if (opts.userAgent) headers.set("User-Agent", opts.userAgent);
      for (const [k, v] of Object.entries(req.headers)) headers.set(k, v);
      r = await (opts.fetch ?? fetch)(req.url, { headers });
      if (r.headers.get("cf-mitigated")?.toLowerCase() === "challenge") return imageChallenge(req.url, headers.get("User-Agent"));
      bytes = new Uint8Array(await r.arrayBuffer());
    } catch {
      return new Response("upstream error", { status: 502, headers: { "Cache-Control": "no-store" } });
    } finally {
      release?.();
    }
    if (!r.ok) {
      const out: Record<string, string> = { "Cache-Control": "no-store" };
      const retryAfter = r.headers.get("Retry-After");
      if (retryAfter) out["Retry-After"] = retryAfter;
      if (limiter && (r.status === 429 || r.status === 503)) {
        const wait = retryAfterMs(retryAfter ? { "retry-after": retryAfter } : undefined);
        if (wait !== undefined || r.status === 429) limiter.pauseUntil(Date.now() + (wait ?? 10_000));
      }
      return new Response(bytes as unknown as ArrayBuffer, { status: r.status, headers: out });
    }
    const upstream: Record<string, string> = {};
    r.headers.forEach((v, k) => (upstream[k] = v));
    const processed = await processPageImage({ info, bridge: await load(), url, bytes, headers: upstream, context });
    const out: Record<string, string> = {
      "Content-Type": processed.format ? `image/${processed.format}` : (r.headers.get("Content-Type") ?? "application/octet-stream"),
      "Cache-Control": "private, max-age=86400",
    };
    if (processed.layout) out[PAGE_LAYOUT_HEADER] = encodePageLayout(processed.layout);
    // Cast: see the downloaded-file route — DOM's BodyInit typing lags Uint8Array<ArrayBufferLike>.
    return new Response(processed.bytes as unknown as ArrayBuffer, { status: 200, headers: out });
  };

  // One limiter per budget a bridge declares — its default, shared by every proxied host it doesn't
  // carve out, plus one per `byHost` group — reconfigured in place if a bridge update changes it.
  const proxyLimiters = new Map<string, RateLimiter>();
  const proxyLimiter = (bridgeId: string, decl: AssetRateLimit | undefined, target: string): RateLimiter | undefined => {
    const resolved = assetBudgetFor(decl, target);
    if (!resolved) return undefined;
    const key = `${bridgeId}#${resolved.key}`;
    let limiter = proxyLimiters.get(key);
    if (limiter) limiter.reconfigure(resolved.budget);
    else {
      // A key the bridge leaves out is unlimited, matching the download engine's reading.
      const { maxConcurrent = Number.MAX_SAFE_INTEGER, minIntervalMs = 0 } = resolved.budget;
      proxyLimiters.set(key, (limiter = new RateLimiter({ maxConcurrent, minIntervalMs })));
    }
    return limiter;
  };

  app.get("/img-proxy", async (c) => {
    const url = c.req.query("url") ?? "";
    // The host's own test-sprite sheet is same-origin (no external host, no allowlist needed).
    if (url === "/test-sprite.svg" || url === "/test-sprite-var.svg") {
      return proxyFetch(new URL(url, c.req.url).href, {});
    }
    const rule = matchProxyRule(url, await proxyRules());
    if (!rule) return c.text("Forbidden", 403);
    return proxyFetch(url, rule.referer ? { Referer: rule.referer } : {}, proxyLimiter(rule.bridgeId, rule.assetRateLimit, url));
  });

  // ── Image route (`BridgeInfo.images`, contract 2.1) ─────────────────────────
  // The loader rewrites a bridge's image URLs into `/bridges/:id/image?url=<original>` when a client
  // can't load them by itself; this applies the bridge's headers and interceptor at fetch time, so
  // a URL that expires is re-resolved instead of being re-requested dead. An image that ends up
  // needing no headers is a redirect (the client loads it directly, from its own cache); one that
  // needs headers is proxied. The bridge is only loaded to intercept.
  //
  // What the interceptor answered is remembered for a while, and the redirect is handed to the
  // browser with the same lifetime. An interceptor is a live, rate-limited round-trip to the source
  // per page, and a reader re-requests this path every time a page it unmounted scrolls back into
  // view — with nothing remembered, paging back over ten pages cost ten of those round-trips in a
  // row. A client that found the remembered target dead asks again with `refresh=<anything>`, which
  // skips and replaces the memory. Failures are never remembered.
  const IMAGE_RESOLVE_TTL_MS = 10 * 60_000;
  const IMAGE_RESOLVE_MAX = 4096;
  const resolvedImages = new Map<string, { req: ResolvedImageRequest; expires: number }>();
  // One line per bridge, as wide as the bridge runs requests at once — see `InterceptQueue`.
  const interceptQueues = new Map<string, InterceptQueue>();
  const interceptQueue = (id: string): InterceptQueue => {
    let queue = interceptQueues.get(id);
    if (!queue) {
      queue = new InterceptQueue(
        () => listingCache?.infos.get(id)?.rateLimit?.maxConcurrent ?? DEFAULT_RATE_LIMIT.maxConcurrent,
      );
      interceptQueues.set(id, queue);
    }
    return queue;
  };
  /** `req` with the bridge's session cookies and User-Agent for its URL, when it has any. */
  const withSession = async (id: string, req: ResolvedImageRequest): Promise<ResolvedImageRequest> => {
    let session: { cookie?: string; userAgent?: string } | undefined;
    try {
      session = await manager.peek?.(id)?.sessionCookies?.(req.url);
    } catch {
      return req;
    }
    if (!session?.cookie) return req;
    const headers = { ...req.headers };
    const has = (name: string) => Object.keys(headers).some((k) => k.toLowerCase() === name);
    headers[has("cookie") ? Object.keys(headers).find((k) => k.toLowerCase() === "cookie")! : "Cookie"] = has("cookie")
      ? `${Object.entries(headers).find(([k]) => k.toLowerCase() === "cookie")![1]}; ${session.cookie}`
      : session.cookie;
    if (session.userAgent && !has("user-agent")) headers["User-Agent"] = session.userAgent;
    return { ...req, headers };
  };

  // ── Web checks: cookies a person earned passing a site's anti-bot check ─────
  // A bridge call that met a check answers 403 `{ challenge: { url, userAgent } }` (see
  // bridgeErrorResponse); the client opens `url` in a web view with that User-Agent, and once the
  // person is through, posts the site's cookies here. They join the bridge's cookie jar, which every
  // later request (and routed image) carries.
  app.post("/bridges/:id/cookies", async (c) => {
    const id = c.req.param("id");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "expected a JSON body" }, 400);
    }
    const parsed = parseCookieImport(body);
    if (!parsed.ok) return c.json({ error: "invalid cookie import", issues: parsed.issues }, 400);
    try {
      const bridge = await manager.get(id);
      if (!bridge.importCookies) return c.json({ error: "this host can't import cookies for this bridge" }, 501);
      await bridge.importCookies(parsed.data.url, parsed.data.cookies, parsed.data.userAgent, parsed.data.values);
      return c.json({ ok: true });
    } catch (e) {
      return bridgeErrorResponse(c, e);
    }
  });

  app.delete("/bridges/:id/cookies", async (c) => {
    const id = c.req.param("id");
    const url = c.req.query("url");
    if (url !== undefined && !/^https?:\/\//i.test(url)) return c.json({ error: "url must be an http(s) URL" }, 400);
    try {
      const bridge = await manager.get(id);
      if (!bridge.clearCookies) return c.json({ error: "this host can't clear cookies for this bridge" }, 501);
      await bridge.clearCookies(url);
      return c.json({ ok: true });
    } catch (e) {
      return bridgeErrorResponse(c, e);
    }
  });

  app.get("/bridges/:id/image", async (c) => {
    const id = c.req.param("id");
    const url = c.req.query("url") ?? "";
    const refresh = c.req.query("refresh") !== undefined;
    const info = (await listing()).infos.get(id);
    if (!info) return c.json({ error: `bridge not found: ${id}` }, 404);
    const memoKey = `${id}
${info.version}
${url}`;
    const now = Date.now();
    let memo = refresh ? undefined : resolvedImages.get(memoKey);
    if (memo && memo.expires <= now) memo = undefined;
    if (!memo) {
      let req: ResolvedImageRequest;
      try {
        req = await resolveImageRequest(info, url, (u) =>
          interceptQueue(id).run(
            `${memoKey}${refresh ? "\nrefresh" : ""}`,
            async () => {
              const bridge = await manager.get(id);
              if (!bridge.interceptImageRequest) throw new ImageRequestRefusedError(`bridge "${id}" has no interceptImageRequest`);
              return bridge.interceptImageRequest(u);
            },
            c.req.raw.signal,
          ),
        );
      } catch (e) {
        if (e instanceof ImageRequestRefusedError) return c.text("Forbidden", 403);
        // Nobody is left to answer.
        if (e instanceof AbandonedError) return new Response(null, { status: 499 });
        return bridgeErrorResponse(c, e);
      }
      memo = { req, expires: now + IMAGE_RESOLVE_TTL_MS };
      // Re-inserting moves the key to the end, so the Map's own order is "least recently resolved".
      resolvedImages.delete(memoKey);
      resolvedImages.set(memoKey, memo);
      while (resolvedImages.size > IMAGE_RESOLVE_MAX) resolvedImages.delete(resolvedImages.keys().next().value!);
    }
    // The bridge's session (cookies a person earned passing the site's check, and the User-Agent it
    // ran with) travels with its images too; an image that needs them can't be a redirect.
    const req = await withSession(id, memo.req);
    const process = info.images?.process ? parseBridgeImagePath(c.req.url)?.process : undefined;
    if (process) {
      try {
        return await processedImage(info, url, req, process.context ?? {}, proxyLimiter(id, info.assetRateLimit, req.url), () =>
          manager.get(id),
        );
      } catch (e) {
        return bridgeErrorResponse(c, e);
      }
    }
    if (Object.keys(req.headers).length === 0) {
      const maxAge = Math.max(0, Math.floor((memo.expires - now) / 1000));
      return new Response(null, { status: 302, headers: { Location: req.url, "Cache-Control": `private, max-age=${maxAge}` } });
    }
    return proxyFetch(req.url, req.headers, proxyLimiter(id, info.assetRateLimit, req.url));
  });

  // ── Links (`BridgeInfo.linkHosts`, contract 2.1) ────────────────────────────
  // Open a pasted or shared web link: ask the installed bridges that cover its host which series
  // (and chapter) it points at. 404 with a `reason` when nothing opens it — `no-bridge` (no
  // installed bridge covers the site) or `not-recognized` (one does, but not this kind of page).
  app.get("/resolve-link", async (c) => {
    const url = c.req.query("url") ?? "";
    try {
      const res = await resolveLink((await listing()).infos.values(), url, async (id, u) => {
        const bridge = await manager.get(id);
        return bridge.resolveUrl ? bridge.resolveUrl(u) : null;
      });
      if (!res.ok) {
        if (res.reason === "invalid-url") return c.json({ error: "not a web link", reason: res.reason }, 400);
        return c.json({ error: "no installed bridge opens this link", reason: res.reason }, 404);
      }
      return c.json({ bridgeId: res.bridgeId, ...res.target });
    } catch (e) {
      return bridgeErrorResponse(c, e);
    }
  });

  // ── Bridge registry ──────────────────────────────────────────────────────────

  app.get("/bridges", async (c) => {
    const list = await c.get("manager").list();
    return c.json(list);
  });

  app.get("/bridges/:id", async (c) => {
    return withBridge(c, async (bridge) => {
      const manager = c.get("manager") as BridgeProvider;
      const settings = bridge.getSettings?.() ?? [];
      const missingRequired = await manager.missingRequired(bridge.info.id);

      // Return current stored values so a UI can prefill the form, but never expose a credential
      // (any kind — a sign-in's cookies too) — instead report which secret keys are set.
      const stored = await manager.storedSettings(bridge.info.id);
      const secretKeys = new Set(settings.filter(isSecretSetting).map((d) => d.key));
      const values: Record<string, SettingValue> = {};
      const secretsSet: string[] = [];
      for (const [k, v] of Object.entries(stored)) {
        if (k === EXCLUDED_TAGS_KEY || k === MAX_CONTENT_RATING_KEY) continue; // reserved host-managed keys, surfaced separately
        if (secretKeys.has(k)) { if (v !== undefined && v !== "") secretsSet.push(k); }
        else values[k] = v;
      }

      const excludedTags = readExcludedTags(stored);
      return c.json({
        info: bridge.info,
        settings: redactSettingSecrets(settings),
        values,
        secretsSet,
        missingRequired,
        configured: missingRequired.length === 0,
        excludedTags,
        // Names folded in from the shared cache (resolving cold ids via the bridge once, then
        // cached). The client renders `excludedTagLabels[id] ?? id`; storage stays id-only.
        excludedTagLabels: await tagLabels.resolve(bridge, excludedTags),
        // Reserved host-managed ceiling (capability "content-rating"); absent/null = no limit.
        maxContentRating: readMaxContentRating(stored) ?? null,
        // The bridge also builds a live form (`/settings/form`); `settings` stays the fallback.
        settingsForm: !!bridge.loadSettings,
      });
    });
  });

  /**
   * The bridge's settings screen as it wants it now (`loadSettings`), already held to its declared
   * settings by the loader. Separate from `GET /bridges/:id` because it may cost the bridge a request
   * to the site, and that route is read far more often than the screen is opened.
   */
  app.get("/bridges/:id/settings/form", async (c) => {
    return withBridge(c, async (bridge) => {
      if (!bridge.loadSettings) return c.json({ error: `bridge "${bridge.info.id}" has no settings form` }, 404);
      return c.json(redactSettingsForm(await bridge.loadSettings()));
    });
  });

  /** Press a settings form's action button. Runs against the saved settings; the client saves first. */
  app.post("/bridges/:id/settings/actions/:key", async (c) => {
    return withBridge(c, async (bridge) => {
      if (!bridge.runSettingAction) return c.json({ error: `bridge "${bridge.info.id}" has no settings actions` }, 404);
      return c.json(await bridge.runSettingAction(c.req.param("key")));
    });
  });

  /** Update user settings for a bridge (e.g. set baseUrl, credentials). Validates against descriptors. */
  app.put("/bridges/:id/settings", async (c) => {
    const id = c.req.param("id");
    let body: Record<string, SettingValue>;
    try {
      body = await c.req.json<Record<string, SettingValue>>();
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    const manager = c.get("manager") as BridgeProvider;
    try {
      const bridge = await manager.get(id);
      const descriptors = bridge.getSettings?.() ?? [];
      const coerced = validateSettingsInput(body, descriptors);
      const updated = await manager.updateSettings(id, coerced);
      return c.json({ settings: updated });
    } catch (e) {
      if (e instanceof BridgeSettingsError) return c.json({ error: e.message, issues: e.issues }, 400);
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, msg.includes("not found") ? 404 : 500);
    }
  });

  /**
   * Replace the bridge's persistent tag exclusions (reserved key, separate from descriptor
   * settings so it sidesteps `validateSettingsInput`'s unknown-key rejection). Body: `{ tags: string[] }`.
   */
  app.put("/bridges/:id/excluded-tags", async (c) => {
    const id = c.req.param("id");
    let body: { tags?: unknown; labels?: unknown };
    try {
      body = await c.req.json<{ tags?: unknown; labels?: unknown }>();
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    if (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== "string")) {
      return c.json({ error: "expected { tags: string[] }" }, 400);
    }
    const tags = [...new Set(body.tags as string[])].filter((t) => t.trim().length > 0);
    // Optional `labels` (id→label) the client already holds — seed the cache so a later detail load
    // folds names in without a `resolveTags` round-trip. Tolerant of a missing/odd shape.
    if (body.labels && typeof body.labels === "object" && !Array.isArray(body.labels)) {
      tagLabels.remember(
        id,
        Object.entries(body.labels as Record<string, unknown>)
          .filter(([, v]) => typeof v === "string")
          .map(([k, v]) => ({ id: k, label: v as string })),
      );
    }
    const manager = c.get("manager") as BridgeProvider;
    try {
      await manager.get(id); // surface 404 for an unknown bridge before persisting
      const updated = await manager.updateSettings(id, { [EXCLUDED_TAGS_KEY]: tags });
      const excludedTags = readExcludedTags(updated);
      return c.json({ excludedTags, excludedTagLabels: tagLabels.known(id, excludedTags) });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, msg.includes("not found") ? 404 : 500);
    }
  });

  /**
   * Set (or clear) the bridge's persistent max content rating (reserved key, capability
   * "content-rating"). Body: `{ rating: "everyone" | "mature" | "adult" | null }` — `null` clears
   * the ceiling (no limit).
   */
  app.put("/bridges/:id/max-content-rating", async (c) => {
    const id = c.req.param("id");
    let body: { rating?: unknown };
    try {
      body = await c.req.json<{ rating?: unknown }>();
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    const raw = body.rating;
    if (raw !== null && raw !== "everyone" && raw !== "mature" && raw !== "adult") {
      return c.json({ error: 'expected { rating: "everyone" | "mature" | "adult" | null }' }, 400);
    }
    // Stored as "" for "no limit" — SettingValue has no null variant, and readMaxContentRating
    // already treats anything other than the three valid ratings as absent.
    const rating: ContentRating | "" = raw === null ? "" : raw;
    const manager = c.get("manager") as BridgeProvider;
    try {
      await manager.get(id); // surface 404 for an unknown bridge before persisting
      const updated = await manager.updateSettings(id, { [MAX_CONTENT_RATING_KEY]: rating });
      return c.json({ maxContentRating: readMaxContentRating(updated) ?? null });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, msg.includes("not found") ? 404 : 500);
    }
  });

  // ── Content endpoints ────────────────────────────────────────────────────────

  /**
   * Read the opaque pagination cursor off a request. Its contents belong to the bridge, so the only
   * thing enforced here is the contract's length ceiling — a client cannot use a huge `?cursor=` to
   * push an oversized string through to a bridge. Absent/empty means "first page".
   */
  const cursorParam = (c: Context): Cursor | undefined | { tooLong: true } => {
    const raw = c.req.query("cursor");
    if (!raw) return undefined;
    return raw.length > CURSOR_MAX_LENGTH ? { tooLong: true } : raw;
  };

  app.get("/bridges/:id/search", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getSearchResults) return c.json({ error: "not supported" }, 400);
      const cursor = cursorParam(c);
      if (typeof cursor === "object") return c.json({ error: "cursor too long" }, 400);
      const options: SearchRequest = { text: c.req.query("q") ?? "", ...(cursor ? { cursor } : {}) };
      // Filters: URL-encoded JSON array of FilterValue in ?filters=.
      const rawFilters = c.req.query("filters");
      if (rawFilters) {
        try {
          options.filters = JSON.parse(rawFilters) as FilterValue[];
        } catch {
          return c.json({ error: "invalid filters: expected URL-encoded JSON array" }, 400);
        }
      }
      // Sort: ?sort=<key>&dir=asc|desc (dir defaults to asc).
      const sortKey = c.req.query("sort");
      if (sortKey) options.sort = { key: sortKey, ascending: c.req.query("dir") !== "desc" };
      const excluded = await excludedTagsFor(c, bridge);
      if (excluded.length) options.excludedTags = excluded;
      const results = await bridge.getSearchResults(options);
      await redactByContentRating(c, bridge, results.items);
      return c.json(results);
    }),
  );

  app.get("/bridges/:id/sort", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getSortOptions) return c.json({ error: "not supported" }, 400);
      return c.json(await bridge.getSortOptions());
    }),
  );

  app.get("/bridges/:id/lists", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getLists) return c.json({ error: "not supported" }, 400);
      const q = c.req.query("q");
      return c.json(await bridge.getLists(q ?? undefined));
    }),
  );

  app.get("/bridges/:id/lists/:listId", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getListItems) return c.json({ error: "not supported" }, 400);
      const cursor = cursorParam(c);
      if (typeof cursor === "object") return c.json({ error: "cursor too long" }, 400);
      const options: ListRequest = cursor ? { cursor } : {};
      const q = c.req.query("q");
      if (q) options.query = q;
      const rawFilters = c.req.query("filters");
      if (rawFilters) {
        try {
          options.filters = JSON.parse(rawFilters) as FilterValue[];
        } catch {
          return c.json({ error: "invalid filters: expected URL-encoded JSON array" }, 400);
        }
      }
      const sortKey = c.req.query("sort");
      if (sortKey) options.sort = { key: sortKey, ascending: c.req.query("dir") !== "desc" };
      const excluded = await excludedTagsFor(c, bridge);
      if (excluded.length) options.excludedTags = excluded;
      const results = await bridge.getListItems(c.req.param("listId"), options);
      await redactByContentRating(c, bridge, results.items);
      return c.json(results);
    }),
  );

  app.get("/bridges/:id/filters", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getFilters) return c.json({ error: "not supported" }, 400);
      return c.json(await bridge.getFilters());
    }),
  );

  app.get("/bridges/:id/tags", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getTags) return c.json({ error: "not supported" }, 400);
      const q = c.req.query("q") ?? "";
      return c.json(await bridge.getTags(q));
    }),
  );

  // ── Favorites (capability "favorites") — backend-synced; the bridge handles auth ──────────────

  app.get("/bridges/:id/favorites", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getFavorites) return c.json({ error: "not supported" }, 400);
      const cursor = cursorParam(c);
      if (typeof cursor === "object") return c.json({ error: "cursor too long" }, 400);
      const results = await bridge.getFavorites(cursor ? { cursor } : {});
      await redactByContentRating(c, bridge, results.items);
      return c.json(results);
    }),
  );

  app.put("/bridges/:id/favorites/:seriesId", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.addFavorite) return c.json({ error: "not supported" }, 400);
      await bridge.addFavorite(c.req.param("seriesId"));
      return c.json({ ok: true });
    }),
  );

  app.delete("/bridges/:id/favorites/:seriesId", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.removeFavorite) return c.json({ error: "not supported" }, 400);
      await bridge.removeFavorite(c.req.param("seriesId"));
      return c.json({ ok: true });
    }),
  );

  app.get("/bridges/:id/favorites/:seriesId", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getFavorites) return c.json({ error: "not supported" }, 400);
      const seriesId = c.req.param("seriesId");
      if (bridge.isFavorite) {
        return c.json({ favorited: await bridge.isFavorite(seriesId) });
      }
      const MAX_PAGES = 20;
      let cursor: Cursor | undefined;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const result = await bridge.getFavorites(cursor ? { cursor } : {});
        if (result.items.some((item) => item.id === seriesId)) return c.json({ favorited: true });
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      return c.json({ favorited: false });
    }),
  );

  // Series detail + chapter list are bridge-first with an OFFLINE FALLBACK to the library's
  // metadata cache: a library entry's page must render when the bridge can't answer — device or
  // server cut off from the source, the source down, or the bridge uninstalled entirely (every one
  // of those surfaces here as a non-ok Response from withContentBridge). Successful live responses
  // write through to the cache for library entries, so it stays as fresh as the user's own
  // browsing; non-library series keep the exact error behavior they had.
  const libMeta = opts.library;
  const covers = opts.covers;

  /**
   * Capture a library entry's cover bytes (fire-and-forget): fetch the entry snapshot's
   * `thumbnailUrl` through the host's page fetcher and store it in the covers blob store, recording
   * the pointer + source URL on the cached detail doc. Triggered on library-add and on the details
   * write-through; skipped while the captured cover's source URL still matches the entry's, so an
   * up-to-date cover costs nothing and a source-side cover change re-captures on the next browse.
   * A failed re-capture keeps the previous blob — stale beats missing.
   */
  const captureCover = (bridgeId: string, seriesId: string): void => {
    if (!libMeta || !covers) return;
    void (async () => {
      const key = entryKey(bridgeId, seriesId);
      const detail = await libMeta.getCachedDetail(key);
      if (!detail) return; // no doc to hang the pointer on
      const url = (await libMeta.getSeries(key))?.thumbnailUrl;
      if (!url) return;
      if (detail.coverFile && detail.coverSourceUrl === url) return; // captured and still current
      const fetched = await covers.fetchPage({ bridgeId, seriesId, chapterId: "__cover__" }, { index: 0, sourceUrl: url });
      const file = `${sanitizeSegment(bridgeId)}/${sanitizeSegment(seriesId)}.${extFor(fetched.contentType ?? url)}`;
      await covers.blobs.write(file, fetched.data);
      await libMeta.setCachedCover(key, file, url);
      // A re-capture whose extension changed leaves the old blob behind — unlink it.
      if (detail.coverFile && detail.coverFile !== file) await covers.blobs.remove([detail.coverFile]).catch(() => {});
    })().catch(() => {});
  };

  /**
   * A series as its downloads recorded it: the snapshot taken when it was enqueued, and the chapters
   * downloaded. The last fallback of the details and chapters routes, after the library's saved copy:
   * a series can be downloaded without being saved, and its chapters are on disk either way, so with
   * the source out of reach there has to be a page to open them from. A gone answer is not such a
   * failure and is never replaced by this.
   */
  const downloadedSeries = async (live: Response, key: string, seriesId: string) => {
    if (!opts.downloads || live.status === 410) return undefined;
    const series = await opts.downloads.getSeries(key).catch(() => undefined);
    if (!series) return undefined;
    return {
      id: seriesId,
      title: series.title,
      ...(series.thumbnailUrl && { thumbnailUrl: series.thumbnailUrl }),
      ...(series.author && { author: series.author }),
      cached: true,
      cachedAt: series.addedAt,
    };
  };
  const downloadedChapters = async (live: Response, key: string) => {
    if (!opts.downloads || live.status === 410) return undefined;
    const listed = await opts.downloads.listChapters(key).catch(() => []);
    // Whole chapters only: a direct series' pages and a chapter kept for a few saved pages are not
    // chapters to list.
    const chapters = listed
      .filter((ch) => ch.chapterId !== DIRECT_CHAPTER_ID && !ch.onlyPages)
      .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity))
      .map((ch) => ({
        id: ch.chapterId,
        name: ch.chapterName || (ch.number !== undefined ? `Chapter ${ch.number}` : ch.chapterId),
        ...(ch.number !== undefined && { number: ch.number }),
        ...(ch.languageCode && { languageCode: ch.languageCode }),
        ...(ch.pageCount > 0 && { pageCount: ch.pageCount }),
      }));
    return chapters.length > 0 ? chapters : undefined;
  };

  app.get("/bridges/:id/series/:seriesId", async (c) => {
    const key = entryKey(c.req.param("id"), c.req.param("seriesId"));
    const live = await withContentBridge(c, async (bridge) => {
      const info = await bridge.getSeriesDetails(c.req.param("seriesId"));
      // Series detail is the one surface that pairs tag id + name — warm the cache for free so
      // later id→label folds (e.g. excluded tags) need no `resolveTags` call.
      for (const grp of info.tagGroups ?? []) {
        if (grp.tagIds) {
          tagLabels.remember(
            bridge.info.id,
            grp.tags.map((label, i) => ({ id: grp.tagIds![i] ?? "", label })).filter((p) => p.id),
          );
        }
      }
      if (!libMeta) return c.json(info);
      const lib = libMeta;
      // Write-through for library entries: refresh the offline detail doc AND reconcile the entry's
      // display snapshot with this fresh, successful info (the source is authoritative for its own
      // metadata — a renamed series or changed cover heals here). Snapshot first-then-cover, so the
      // capture's staleness check sees the entry's up-to-date thumbnailUrl.
      //
      // The detail write is awaited because the answer carries whatever removal record it leaves: a
      // detail succeeding clears only a removal the detail call heard, and one the pages call heard
      // (some sources' metadata API still describes a taken-down series) stays and rides on this live
      // answer, so the page says "removed" without waiting for the pages to fail again.
      await lib.cacheSeriesDetail(key, info).catch(() => {});
      void (async () => {
        await lib.refreshSnapshot(key, info);
        captureCover(c.req.param("id"), c.req.param("seriesId"));
      })().catch(() => {});
      const removal = (await lib.getSeries(key).catch(() => undefined))?.removal;
      return c.json(removal ? { ...info, removal } : info);
    });
    if (live.ok) return live;
    const downloaded = async () => {
      const series = await downloadedSeries(live, key, c.req.param("seriesId"));
      return series ? c.json(series) : live;
    };
    if (!libMeta) return downloaded();
    // A gone answer is recorded on the entry; any other failure still reports a removal recorded
    // earlier, so the page keeps saying so while offline.
    const gone = await goneAnswer(live);
    const removal = gone
      ? await libMeta.recordSeriesGone(key, gone.reason, { via: "details" }).catch(() => undefined)
      : (await libMeta.getSeries(key).catch(() => undefined))?.removal;
    const cached = await libMeta.getCachedDetail(key).catch(() => undefined);
    if (!cached) return downloaded();
    // Additive fields on the SeriesInfo shape — clients render the saved detail and may show a
    // "showing saved details" affordance off `cached`/`cachedAt`, or a "removed from the source" one
    // off `removal`. A captured cover replaces the (likely unreachable) live thumbnail URL with this
    // host's own cover route.
    const info = cached.coverFile
      ? {
          ...cached.info,
          thumbnailUrl: `/library/collected/series/${encodeURIComponent(c.req.param("id"))}/${encodeURIComponent(c.req.param("seriesId"))}/cover`,
        }
      : cached.info;
    return c.json({ ...info, cached: true, cachedAt: cached.cachedAt, ...(removal && { removal }) });
  });

  app.get("/bridges/:id/series/:seriesId/related", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getRelatedSeries) return c.json([]);
      return c.json(await bridge.getRelatedSeries(c.req.param("seriesId")));
    }),
  );

  // ── Comments (capability "comments") — the source's own threads, read-only ─────────────────────
  // `?chapterId=` picks a chapter's thread (absent = the series thread), `?parentId=` lists one
  // comment's replies, `?sort=` is one of `info.comments.sorts`, `?cursor=` resumes.

  app.get("/bridges/:id/series/:seriesId/comments", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getComments) return c.json({ error: "not supported" }, 400);
      const cursor = cursorParam(c);
      if (typeof cursor === "object") return c.json({ error: "cursor too long" }, 400);
      const chapterId = c.req.query("chapterId");
      const sort = c.req.query("sort");
      const parentId = c.req.query("parentId");
      const req: CommentsRequest = {
        target: { seriesId: c.req.param("seriesId"), ...(chapterId ? { chapterId } : {}) },
        ...(sort ? { sort } : {}),
        ...(parentId ? { parentId } : {}),
        ...(cursor ? { cursor } : {}),
      };
      try {
        return c.json(await bridge.getComments(req));
      } catch (e) {
        // A request the core refused before the bridge ran (a scope or sort this bridge doesn't
        // have) is the caller's mistake. Sniffed by message so it holds across proxied bridges too.
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("rejected before calling the bridge")) return c.json({ error: msg }, 400);
        throw e;
      }
    }),
  );

  app.get("/bridges/:id/series/:seriesId/chapters", async (c) => {
    const key = entryKey(c.req.param("id"), c.req.param("seriesId"));
    const live = await withContentBridge(c, async (bridge) => {
      if (!bridge.getChapters) return c.json({ error: "not supported" }, 400);
      const chapters = await bridge.getChapters(c.req.param("seriesId"));
      // syncChapters throws for non-library series — the catch keeps this a library-only capture.
      void libMeta?.syncChapters(key, chapters).catch(() => {});
      return c.json(chapters);
    });
    if (live.ok) return live;
    const downloaded = async () => {
      const chapters = await downloadedChapters(live, key);
      return chapters ? c.json(chapters) : live;
    };
    if (!libMeta) return downloaded();
    const gone = await goneAnswer(live);
    if (gone) await libMeta.recordSeriesGone(key, gone.reason, { via: "chapters" }).catch(() => undefined);
    const cached = await libMeta.getCachedChapters(key).catch(() => undefined);
    if (!cached) return downloaded();
    return c.json(cached.chapters); // same Chapter[] shape as live — array responses carry no marker
  });

  // Pages have no saved fallback here (downloads are read without asking), but their answer still
  // goes on the entry: opening a chapter may be the first thing to hear the series is gone, and the
  // pages coming back is the only thing that disproves a removal the pages call heard.
  const recordGone = async (c: { req: { param: (k: string) => string } }, live: Response): Promise<Response> => {
    if (!libMeta) return live;
    const key = entryKey(c.req.param("id"), c.req.param("seriesId"));
    if (live.ok) {
      await libMeta.clearSeriesGone(key, "pages").catch(() => undefined);
    } else {
      const gone = await goneAnswer(live);
      if (gone) await libMeta.recordSeriesGone(key, gone.reason, { via: "pages" }).catch(() => undefined);
    }
    return live;
  };

  app.get("/bridges/:id/series/:seriesId/chapters/:chapterId/pages", async (c) =>
    recordGone(
      c,
      await withContentBridge(c, async (bridge) => {
        if (!bridge.getChapterPages) return c.json({ error: "not supported" }, 400);
        return c.json(
          await bridge.getChapterPages(c.req.param("seriesId"), c.req.param("chapterId")),
        );
      }),
    ),
  );

  app.get("/bridges/:id/series/:seriesId/pages", async (c) =>
    recordGone(
      c,
      await withContentBridge(c, async (bridge) => {
        if (!bridge.getSeriesPages) return c.json({ error: "not supported" }, 400);
        return c.json(await bridge.getSeriesPages(c.req.param("seriesId")));
      }),
    ),
  );

  // Lazy per-page image resolver: the bridge's getSeriesPages returns proxy URLs pointing here
  // instead of resolving every CDN URL upfront. The hash and gid-pagenum ref are embedded in
  // the URL so no server-side cache is needed between the two calls.
  app.get("/bridges/:id/series/:seriesId/page-image/:hash/:gidRef", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.resolvePage) return c.json({ error: "not supported" }, 404);
      const url = await bridge.resolvePage(
        c.req.param("seriesId"),
        c.req.param("hash"),
        c.req.param("gidRef"),
      );
      return Response.redirect(url, 302);
    }),
  );

  // Per-page lazy thumbnail resolver: returns the thumbnail descriptor for a single page as JSON.
  app.get("/bridges/:id/series/:seriesId/page-thumb/:pageIndex", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.getPageThumbnail) return c.json({ error: "not supported" }, 404);
      const pageIndex = Number(c.req.param("pageIndex"));
      if (!Number.isFinite(pageIndex) || pageIndex < 0) return c.json({ error: "pageIndex must be a non-negative integer" }, 400);
      const thumbnail = await bridge.getPageThumbnail(c.req.param("seriesId"), Math.floor(pageIndex));
      return c.json(thumbnail);
    }),
  );

  // ── Read-sync (capability "read-sync") ────────────────────────────────────────

  app.post("/bridges/:id/series/:seriesId/chapters/:chapterId/read", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.markChapterRead) return c.json({ error: "not supported" }, 400);
      await bridge.markChapterRead(c.req.param("seriesId"), c.req.param("chapterId"));
      return c.json({ ok: true });
    }),
  );

  app.delete("/bridges/:id/series/:seriesId/chapters/:chapterId/read", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.markChapterUnread) return c.json({ error: "not supported" }, 400);
      await bridge.markChapterUnread(c.req.param("seriesId"), c.req.param("chapterId"));
      return c.json({ ok: true });
    }),
  );

  app.put("/bridges/:id/series/:seriesId/status", (c) =>
    withContentBridge(c, async (bridge) => {
      if (!bridge.setSeriesStatus) return c.json({ error: "not supported" }, 400);
      const b = await c.req.json<{ status?: string }>().catch(() => ({ status: undefined }));
      if (!b.status) return c.json({ error: "status is required" }, 400);
      const parsed = bridgeSeriesStatusSchema.safeParse(b.status);
      if (!parsed.success) return c.json({ error: `invalid status: ${b.status}` }, 400);
      await bridge.setSeriesStatus(c.req.param("seriesId"), parsed.data);
      return c.json({ ok: true });
    }),
  );

  // ── Library (optional local tracking module) ──────────────────────────────────
  // Mounted only when a Library service is supplied; cross-bridge, keyed by (bridgeId, seriesId).

  const trackerMgr = opts.trackers;
  const body = async <T>(c: { req: { json: <U>() => Promise<U> } }): Promise<T | undefined> => {
    try { return await c.req.json<T>(); } catch { return undefined; }
  };

  const lib = opts.library;
  const runtime = opts.runtime;
  if (lib) {
    const keyOf = (c: { req: { param: (k: string) => string } }) =>
      entryKey(c.req.param("bridgeId"), c.req.param("seriesId"));

    app.get("/library", async (c) => {
      const collection = c.req.query("collection");
      const collections = c.req.query("collections");
      const q = c.req.query("q");
      const sort = c.req.query("sort");
      const dir = c.req.query("dir");
      const readState = c.req.query("readState");
      const validSort = sort === "added" || sort === "title" || sort === "lastRead" || sort === "unread";
      const validReadState =
        readState === "unstarted" || readState === "behind" || readState === "caught-up" || readState === "finished";
      return c.json(
        await lib.getLibrary({
          ...(collection && { collection }),
          ...(collections && { collections: collections.split(",").filter(Boolean) }),
          ...(c.req.query("uncollected") === "true" && { uncollected: true }),
          ...(q && { q }),
          ...(c.req.query("unreadOnly") === "true" && { unreadOnly: true }),
          ...(c.req.query("removed") === "true" && { removed: true }),
          ...(validReadState && { readState }),
          ...(validSort && { sort: sort as "added" | "title" | "lastRead" | "unread" }),
          ...((dir === "asc" || dir === "desc") && { dir }),
        }),
      );
    });

    app.get("/library/history", async (c) => {
      const limit = c.req.query("limit");
      const includeHidden = c.req.query("includeHidden") === "1";
      return c.json(await lib.getHistory(limit ? Number(limit) : undefined, { includeHidden }));
    });

    app.delete("/library/history/:bridgeId/:seriesId", async (c) => {
      await lib.clearHistoryEntry(c.req.param("bridgeId"), c.req.param("seriesId"));
      return c.json({ ok: true });
    });

    app.post("/reading-history", async (c) => {
      const b = await body<{ bridgeId?: string; seriesId?: string; title?: string; thumbnailUrl?: string; coverForm?: string; readingDirection?: string; chapterId?: string; chapterName?: string; lastPage?: number; pageCount?: number; lastReadAt?: number }>(c);
      if (!b?.bridgeId || !b.seriesId || !b.title) return c.json({ error: "bridgeId, seriesId, title required" }, 400);
      const coverForm = coverFormSchema.safeParse(b.coverForm);
      const readingDirection = readingDirectionSchema.safeParse(b.readingDirection);
      await lib.recordRead({
        bridgeId: b.bridgeId,
        seriesId: b.seriesId,
        title: b.title,
        lastReadAt: b.lastReadAt ?? Date.now(),
        ...(b.thumbnailUrl !== undefined && { thumbnailUrl: b.thumbnailUrl }),
        ...(coverForm.success && { coverForm: coverForm.data }),
        ...(readingDirection.success && { readingDirection: readingDirection.data }),
        ...(b.chapterId !== undefined && { lastReadChapterId: b.chapterId }),
        ...(b.chapterName !== undefined && { lastReadChapterName: b.chapterName }),
        ...(b.lastPage !== undefined && { lastPage: b.lastPage }),
        ...(b.pageCount !== undefined && { pageCount: b.pageCount }),
      });
      return c.json({ ok: true });
    });

    // ── Collections & collected items ───────────────────────────────────────────
    // Collecting a series, a chapter, or a single PAGE into user-named collections — local user
    // data. "Favorites" deliberately does not appear on this surface: that word belongs to the
    // bridge-account per-series capability served under `/bridges/:id/favorites`, which is
    // unrelated. Hence the `/library` namespace, never `/bridges`.
    //
    // The explicit type segment (`series|chapter|page`) is what keeps this family unambiguous —
    // no literal path ever competes with a pattern, which was the standing hazard of the old
    // favorite-pages layout. Items are addressed by COORDINATES everywhere, never by their derived
    // id: a reconcile that relocates a target re-keys the record, so an id a client held would 404.

    /** Parse a 0-based page index path segment; undefined for anything non-integral
     *  (`Number("")` is 0, so the empty string is rejected explicitly). */
    const pageIndexParam = (raw: string): number | undefined => {
      const idx = Number(raw);
      return raw === "" || !Number.isInteger(idx) || idx < 0 ? undefined : idx;
    };

    app.get("/library/collected", async (c) => {
      const type = c.req.query("type");
      const validType = type === "series" || type === "chapter" || type === "page";
      const sort = c.req.query("sort");
      const validSort = sort === "added" || sort === "series" || sort === "chapter";
      const dir = c.req.query("dir");
      const collection = c.req.query("collection");
      const series = c.req.query("series");
      const q = c.req.query("q");
      const query: CollectionItemsQuery = {
        ...(validType && { type: type as CollectionItemType }),
        ...(validSort && { sort: sort as "added" | "series" | "chapter" }),
        ...((dir === "asc" || dir === "desc") && { dir }),
        ...(collection && { collection }),
        ...(series && { series }),
        ...(q && { q }),
      };
      return c.json(await lib.getCollectionItems(query));
    });

    // The favorited page INDICES for one chapter. The reader loads this once when a chapter opens
    // and keeps its favorite button correct across every page turn with zero further requests —
    // deliberately not a per-page status check, which would fire once per turn.
    app.get("/library/collected/page/:bridgeId/:seriesId/:chapterId/indices", async (c) =>
      c.json(
        await lib.getCollectedPageIndices(c.req.param("bridgeId"), c.req.param("seriesId"), c.req.param("chapterId")),
      ),
    );

    // Re-anchor ONE chapter's page favorites against its freshly-fetched page list, returning the
    // indices to trust. The reader already holds that list when a chapter opens, so this repairs
    // favorites the source shifted (a page inserted ahead of them) with no extra fetch — and
    // reports the ones it could not locate instead of letting them silently point at the wrong
    // page. Lazy and per-chapter by design: opening one chapter of a 2,000-chapter series touches
    // that chapter's favorites and nothing else.
    app.post("/library/collected/page/:bridgeId/:seriesId/:chapterId/reconcile", async (c) => {
      const b = await body<{ pages?: unknown }>(c);
      if (!Array.isArray(b?.pages)) return c.json({ error: "pages is required" }, 400);
      // Position IS the page index. Both fields are optional and `contentHash` is expected to be
      // sparse — callers send hashes only for pages they already hold bytes for. A junk element
      // degrades to an empty ref rather than rejecting the whole chapter's reconcile, and still
      // counts toward the length, which is the fallback signal.
      const pages: ChapterPageRef[] = b.pages.map((raw) => {
        const p = (raw ?? {}) as { url?: unknown; contentHash?: unknown };
        return {
          ...(typeof p.url === "string" && { url: p.url }),
          ...(typeof p.contentHash === "string" && { contentHash: p.contentHash }),
        };
      });
      return c.json(
        await lib.reconcileChapterPages(
          c.req.param("bridgeId"),
          c.req.param("seriesId"),
          c.req.param("chapterId"),
          pages,
        ),
      );
    });

    // A removed SERIES takes its offline detail doc with it — and that doc is where the captured
    // cover blob's path lives. So the pointer has to be read BEFORE the removal, or the blob is
    // orphaned on disk with nothing left pointing at it.
    const coverPointer = async (key: string): Promise<string | undefined> =>
      covers ? (await lib.getCachedDetail(key))?.coverFile : undefined;
    const unlinkCover = async (file: string | undefined): Promise<void> => {
      if (file) await covers!.blobs.remove([file]).catch(() => {});
    };

    // Membership assignment, per type — coordinates in the path, like everything else here. An
    // empty list leaves the item saved and unfiled; removal is the item's own DELETE.
    const setCollections = async (c: Context, id: string) => {
      const b = await body<{ collectionIds?: string[] }>(c);
      if (!b?.collectionIds) return c.json({ error: "collectionIds is required" }, 400);
      try { return c.json(await lib.setItemCollections(id, b.collectionIds)); }
      catch (e) { return c.json({ error: e instanceof Error ? e.message : String(e) }, 404); }
    };

    app.put("/library/collected/series/:bridgeId/:seriesId/collections", (c) =>
      setCollections(
        c,
        collectionItemId({ type: "series", bridgeId: c.req.param("bridgeId"), seriesId: c.req.param("seriesId") }),
      ),
    );
    app.put("/library/collected/chapter/:bridgeId/:seriesId/:chapterId/collections", (c) =>
      setCollections(
        c,
        collectionItemId({ type: "chapter", bridgeId: c.req.param("bridgeId"), seriesId: c.req.param("seriesId"), chapterId: c.req.param("chapterId") }),
      ),
    );
    app.put("/library/collected/page/:bridgeId/:seriesId/:chapterId/:pageIndex/collections", (c) => {
      const pageIndex = pageIndexParam(c.req.param("pageIndex"));
      if (pageIndex === undefined) return c.json({ error: "pageIndex must be a non-negative integer" }, 400);
      return setCollections(
        c,
        collectionItemId({ type: "page", bridgeId: c.req.param("bridgeId"), seriesId: c.req.param("seriesId"), chapterId: c.req.param("chapterId"), pageIndex }),
      );
    });

    // Favorite / unfavorite, per type. PUT is IDEMPOTENT and MERGES — the id derives from the
    // coordinates, a supplied snapshot field wins as the fresher value, an omitted one is
    // preserved (see Library.collectPage's doc for why partial PUTs are a supported pattern).

    // Collecting a series is what "add to library" used to be, so this route carries what POST
    // /library/entries did. The body is optional where a runtime is attached: a missing
    // `seriesTitle` is resolved from the bridge along with the thumbnail, author and external ids,
    // and the offline detail + chapter seed are captured. A library-only host supplies it itself.
    app.put("/library/collected/series/:bridgeId/:seriesId", async (c) => {
      const bridgeId = c.req.param("bridgeId");
      const seriesId = c.req.param("seriesId");
      const b =
        (await body<{
          seriesTitle?: string;
          thumbnailUrl?: string;
          thumbnailAspect?: number;
          coverForm?: string;
          readingDirection?: string;
          author?: string;
          externalIds?: Record<string, string | number>;
          collectionIds?: string[];
        }>(c)) ?? {};
      const coverForm = coverFormSchema.safeParse(b.coverForm);
      const readingDirection = readingDirectionSchema.safeParse(b.readingDirection);
      const snap = {
        ...(b.seriesTitle !== undefined && { seriesTitle: b.seriesTitle }),
        ...(b.thumbnailUrl !== undefined && { thumbnailUrl: b.thumbnailUrl }),
        ...(isAspect(b.thumbnailAspect) && { thumbnailAspect: b.thumbnailAspect }),
        ...(coverForm.success && { coverForm: coverForm.data }),
        ...(readingDirection.success && { readingDirection: readingDirection.data }),
        ...(b.author !== undefined && { author: b.author }),
        ...(b.externalIds !== undefined && { externalIds: b.externalIds }),
        ...(b.collectionIds !== undefined && { collectionIds: b.collectionIds }),
      };
      if (!runtime) {
        if (!b.seriesTitle) return c.json({ error: "seriesTitle is required" }, 400);
        return c.json(await lib.collectSeries({ bridgeId, seriesId }, { ...snap, seriesTitle: b.seriesTitle }));
      }
      try {
        const result = await runtime.collectSeries(bridgeId, seriesId, snap);
        // Guaranteed-offline cover: capture the collected series' cover bytes (fire-and-forget).
        captureCover(bridgeId, seriesId);
        return c.json(result);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return c.json({ error: msg }, msg.includes("not found") ? 404 : 500);
      }
    });

    // Uncollecting a series takes its satellite documents with it (see Library.removeSeries) —
    // including the offline detail that holds the cover pointer, so the blob is read first and
    // unlinked after. Its chapter and page items are NOT touched: those memberships are their own.
    app.delete("/library/collected/series/:bridgeId/:seriesId", async (c) => {
      const cover = await coverPointer(keyOf(c));
      await lib.uncollectItem({ type: "series", bridgeId: c.req.param("bridgeId"), seriesId: c.req.param("seriesId") });
      await unlinkCover(cover);
      return c.json({ ok: true });
    });

    app.put("/library/collected/chapter/:bridgeId/:seriesId/:chapterId", async (c) => {
      const b = await body<{ seriesTitle?: string; chapterName?: string; number?: number; languageCode?: string }>(c);
      if (!b?.seriesTitle) return c.json({ error: "seriesTitle is required" }, 400);
      return c.json(
        await lib.collectChapter(
          { bridgeId: c.req.param("bridgeId"), seriesId: c.req.param("seriesId"), chapterId: c.req.param("chapterId") },
          {
            seriesTitle: b.seriesTitle,
            ...(b.chapterName !== undefined && { chapterName: b.chapterName }),
            ...(b.number !== undefined && { number: b.number }),
            ...(b.languageCode !== undefined && { languageCode: b.languageCode }),
          },
        ),
      );
    });
    app.delete("/library/collected/chapter/:bridgeId/:seriesId/:chapterId", async (c) => {
      await lib.uncollectItem({
        type: "chapter",
        bridgeId: c.req.param("bridgeId"),
        seriesId: c.req.param("seriesId"),
        chapterId: c.req.param("chapterId"),
      });
      return c.json({ ok: true });
    });

    app.put("/library/collected/page/:bridgeId/:seriesId/:chapterId/:pageIndex", async (c) => {
      const pageIndex = pageIndexParam(c.req.param("pageIndex"));
      if (pageIndex === undefined) return c.json({ error: "pageIndex must be a non-negative integer" }, 400);
      const b = await body<{ seriesTitle?: string; chapterName?: string; pageCount?: number; sourceUrl?: string; contentHash?: string }>(c);
      if (!b?.seriesTitle) return c.json({ error: "seriesTitle is required" }, 400);
      return c.json(
        await lib.collectPage(
          { bridgeId: c.req.param("bridgeId"), seriesId: c.req.param("seriesId"), chapterId: c.req.param("chapterId"), pageIndex },
          {
            seriesTitle: b.seriesTitle,
            ...(b.chapterName !== undefined && { chapterName: b.chapterName }),
            ...(b.pageCount !== undefined && { pageCount: b.pageCount }),
            ...(b.sourceUrl !== undefined && { sourceUrl: b.sourceUrl }),
            ...(b.contentHash !== undefined && { contentHash: b.contentHash }),
          },
        ),
      );
    });
    app.delete("/library/collected/page/:bridgeId/:seriesId/:chapterId/:pageIndex", async (c) => {
      const pageIndex = pageIndexParam(c.req.param("pageIndex"));
      if (pageIndex === undefined) return c.json({ error: "pageIndex must be a non-negative integer" }, 400);
      await lib.uncollectItem({
        type: "page",
        bridgeId: c.req.param("bridgeId"),
        seriesId: c.req.param("seriesId"),
        chapterId: c.req.param("chapterId"),
        pageIndex,
      });
      return c.json({ ok: true });
    });

    // ── Collections ─────────────────────────────────────────────────────────────
    // THE user-grouping concept: any favorite item files into these (the old library "lists"
    // retired into this system). Same CRUD + reorder shape lists had; collection ids are stable
    // UUIDs, so id-addressing is safe here (unlike items, whose derived ids re-key).

    app.get("/library/collections", async (c) => c.json(await lib.getCollections()));

    app.post("/library/collections", async (c) => {
      const b = await body<{ name?: string }>(c);
      if (!b?.name) return c.json({ error: "name is required" }, 400);
      return c.json(await lib.createCollection(b.name), 201);
    });

    app.post("/library/collections/reorder", async (c) => {
      const b = await body<{ orderedIds?: string[] }>(c);
      if (!b?.orderedIds) return c.json({ error: "orderedIds is required" }, 400);
      await lib.reorderCollections(b.orderedIds);
      return c.json({ ok: true });
    });

    app.patch("/library/collections/:id", async (c) => {
      const b = await body<{ name?: string }>(c);
      if (!b?.name) return c.json({ error: "name is required" }, 400);
      try { await lib.renameCollection(c.req.param("id"), b.name); return c.json({ ok: true }); }
      catch (e) { return c.json({ error: e instanceof Error ? e.message : String(e) }, 404); }
    });

    // Deleting a collection strips its id from every member; the members stay saved.
    app.delete("/library/collections/:id", async (c) => {
      await lib.deleteCollection(c.req.param("id"));
      return c.json({ ok: true });
    });

    // Import from bridge favorites — read-only classification of every favorite against the library
    // ("new" / already here from this bridge / another source for something already here), so a
    // client can show the list for confirmation before anything is written.
    app.get("/library/import/bridges/:id/favorites/preview", (c) =>
      withContentBridge(c, async (bridge) => {
        if (!bridge.getFavorites) return c.json({ error: "bridge does not support favorites" }, 400);
        return c.json(await runtime!.previewBridgeFavoritesImport(c.req.param("id")));
      }),
    );

    // Import from bridge favorites. With an `items` body the client is importing exactly what the
    // user confirmed from the preview above (favorites are not re-fetched); without one this fetches
    // all pages and bulk-adds everything not already present.
    app.post("/library/import/bridges/:id/favorites", (c) =>
      withContentBridge(c, async (bridge) => {
        if (!bridge.getFavorites) return c.json({ error: "bridge does not support favorites" }, 400);
        const b = await body<{ items?: FavoritesImportItem[]; collectionIds?: string[] }>(c);
        if (b?.items !== undefined && !Array.isArray(b.items)) {
          return c.json({ error: "items must be an array" }, 400);
        }
        if (b?.collectionIds !== undefined && (!Array.isArray(b.collectionIds) || !b.collectionIds.every((id) => typeof id === "string"))) {
          return c.json({ error: "collectionIds must be an array of strings" }, 400);
        }
        const items = b?.items
          ?.filter((i) => i && typeof i.seriesId === "string" && typeof i.title === "string")
          .map(({ thumbnailAspect, coverForm, readingDirection, ...i }) => ({
            ...i,
            ...(isAspect(thumbnailAspect) && { thumbnailAspect }),
            ...(coverFormSchema.safeParse(coverForm).success && { coverForm }),
            ...(readingDirectionSchema.safeParse(readingDirection).success && { readingDirection }),
          }));
        return c.json(await runtime!.importBridgeFavorites(c.req.param("id"), items, {
          ...(b?.collectionIds !== undefined && { collectionIds: b.collectionIds }),
        }));
      }),
    );

    // Import from a tracker's list. Three steps, each its own request so a host can show progress
    // and let the user confirm or cancel between them:
    //   preview — the tracker's whole list classified against the library (read-only);
    //   resolve — find the source series for entries the library doesn't have, on one bridge;
    //   import  — add/link the confirmed pairs. Push-only for series already here; a tracker's
    //             progress seeds read state only on a series the library didn't have (`seedProgress`).
    // Resolve and import take at most MAX_TRACKER_IMPORT_BATCH entries per call — see that constant.
    // Mounted only with a TrackerManager, like the /trackers routes.
    if (trackerMgr) {
      const trackerStatus = (e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        return { error: msg, status: msg.includes("not found") ? 404 : 400 } as const;
      };

      app.get("/library/import/trackers/:id/preview", async (c) => {
        try {
          return c.json(await runtime!.previewTrackerImport(c.req.param("id")));
        } catch (e) {
          const { error, status } = trackerStatus(e);
          return c.json({ error }, status);
        }
      });

      app.post("/library/import/trackers/:id/resolve", async (c) => {
        const parsed = trackerImportResolveRequestSchema.safeParse(await body<unknown>(c));
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "invalid body" }, 400);
        try {
          await trackerMgr.get(c.req.param("id"));
          return c.json(await runtime!.resolveTrackerImport(c.req.param("id"), parsed.data.bridgeId, parsed.data.entries));
        } catch (e) {
          const { error, status } = trackerStatus(e);
          return c.json({ error }, status);
        }
      });

      app.post("/library/import/trackers/:id", async (c) => {
        const parsed = trackerImportRequestSchema.safeParse(await body<unknown>(c));
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "invalid body" }, 400);
        const { items, collectionIds, seedProgress } = parsed.data;
        try {
          return c.json(await runtime!.importTrackerEntries(c.req.param("id"), items, {
            ...(collectionIds !== undefined && { collectionIds }),
            seedProgress,
          }));
        } catch (e) {
          const { error, status } = trackerStatus(e);
          return c.json({ error }, status);
        }
      });
    }

    // ── Backup ──────────────────────────────────────────────────────────────────
    // The library as one document, and the way back from one. The library's part is `Library`'s;
    // what this adds on the way out is a note of where its series came from, so a client can say
    // where to get a bridge the backup needs. Restoring acts on none of it: a file can put library
    // records back, never add a registry or install code.

    /** Bridge ids the library holds something under that aren't installed here. */
    const missingBridgeIds = async (): Promise<string[]> => {
      const installed = new Set((await manager.list()).map((b) => b.info.id));
      return (await lib.referencedBridgeIds()).filter((id) => !installed.has(id));
    };

    const backupSources = async (): Promise<LibraryBackupSources | undefined> => {
      const registry = opts.registry;
      if (!registry) return undefined;
      const fromRegistry = (list: Array<{ id: string; registryUrl?: string | null }>) =>
        list.flatMap((i) => (i.registryUrl ? [{ id: i.id, registryUrl: i.registryUrl }] : []));
      // An uninstalled bridge's series are in the backup too; say where it came from (or, failing
      // that, a saved registry known to offer it) so a restore can point at it. Never the network:
      // exporting a backup must not wait on a registry host.
      const missing = registry.describeBridges
        ? await registry.describeBridges(await missingBridgeIds(), { network: false })
        : [];
      return {
        registries: (await registry.list()).map((r) => ({ url: r.url })),
        bridges: [...fromRegistry(await registry.allInstalled()), ...fromRegistry(missing)],
        trackers: fromRegistry(await registry.allInstalledTrackers()),
      };
    };

    // Series whose bridge isn't installed — uninstalled, or never installed on this host (a synced
    // or restored library). A client can't list them correctly without this: it names them, hides
    // the adult ones when the user hides adult content, and opens a `direct` bridge's as pages.
    app.get("/library/missing-bridges", async (c) => {
      const ids = await missingBridgeIds();
      const described = opts.registry?.describeBridges
        ? await opts.registry.describeBridges(ids)
        : ids.map((id) => ({ id }));
      return c.json(described);
    });

    app.get("/library/backup", async (c) => {
      const sources = await backupSources();
      return c.json({ ...(await lib.exportBackup()), ...(sources && { sources }) });
    });

    app.post("/library/backup/restore", async (c) => {
      let parsed: ReturnType<typeof readLibraryBackup>;
      try {
        parsed = readLibraryBackup(await body<unknown>(c));
      } catch (e) {
        if (e instanceof LibraryBackupError) return c.json({ error: e.message }, 400);
        throw e;
      }
      return c.json({ restored: await lib.restoreBackup(parsed.backup), skipped: parsed.skipped });
    });

    // The bytes the library occupies on this host — store documents plus captured cover blobs.
    // Powers the client Storage screen's library figure, host-aware through the transport (device
    // AsyncStorage docs when embedded, the server's library dir when remote).
    app.get("/library/usage", async (c) => {
      const docs = (await lib.diskUsage().catch(() => undefined)) ?? 0;
      const coverBytes = (await covers?.blobs.usage?.().catch(() => undefined)) ?? 0;
      return c.json({ diskBytes: docs + coverBytes });
    });

    // The captured cover bytes for a library entry — the offline details fallback points
    // `thumbnailUrl` here. Moderate caching: unlike downloaded pages, a cover can change.
    if (covers?.blobs.read) {
      app.get("/library/collected/series/:bridgeId/:seriesId/cover", async (c) => {
        const detail = await lib.getCachedDetail(keyOf(c));
        if (!detail?.coverFile) return c.json({ error: "no cover captured" }, 404);
        const data = await covers.blobs.read!(detail.coverFile);
        if (!data) return c.json({ error: "cover blob missing" }, 404);
        return new Response(data as unknown as ArrayBuffer, {
          headers: { "Content-Type": contentTypeFor(detail.coverFile), "Cache-Control": "max-age=86400" },
        });
      });
    }

    app.get("/library/collected/series/:bridgeId/:seriesId", async (c) => {
      const key = keyOf(c);
      const series = await lib.getSeriesView(key);
      if (!series) return c.json({ error: "series not collected" }, 404);
      return c.json({ series, progress: await lib.getProgress(key), resume: await lib.getResume(key) });
    });

    // The chapter list as last synced, with its age — what a client shows straight away while the
    // live list is fetched, and all it has once the bridge can't answer.
    app.get("/library/collected/series/:bridgeId/:seriesId/chapters", async (c) => {
      const saved = await lib.getCachedChapters(keyOf(c)).catch(() => undefined);
      if (!saved) return c.json({ error: "no saved chapter list" }, 404);
      return c.json(saved);
    });

    app.post("/library/collected/series/:bridgeId/:seriesId/sync", async (c) => {
      const b = await body<{ chapters?: Chapter[] }>(c);
      if (!b?.chapters) return c.json({ error: "chapters is required" }, 400);
      return withCollectedSeries(c, () => lib.syncChapters(keyOf(c), b.chapters!));
    });

    app.get("/library/collected/series/:bridgeId/:seriesId/progress", async (c) =>
      c.json(await lib.getProgress(keyOf(c))),
    );

    // Wipe a series' read state on purpose. Uncollecting deliberately preserves progress, so this
    // is the only route that destroys it — and it works on a series that is no longer collected,
    // which is how progress orphaned by an uncollect is reclaimed.
    app.delete("/library/collected/series/:bridgeId/:seriesId/progress", async (c) => {
      await lib.resetProgress(keyOf(c));
      return c.json({ ok: true });
    });

    app.put("/library/collected/series/:bridgeId/:seriesId/progress/:chapterId", async (c) => {
      const b = (await body<{ read?: boolean; lastPage?: number; pageCount?: number; chapterName?: string; number?: number }>(c)) ?? {};
      const chapterId = c.req.param("chapterId");
      const bridgeId = c.req.param("bridgeId");
      const seriesId = c.req.param("seriesId");
      return withCollectedSeries(c, () => {
        if (b.lastPage !== undefined) {
          return runtime!.setProgress(bridgeId, seriesId, chapterId, b.lastPage, b.pageCount, b.chapterName, b.number);
        }
        return runtime!.markRead(bridgeId, seriesId, chapterId, b.read ?? true, b.chapterName, b.number);
      });
    });

    app.post("/library/collected/series/:bridgeId/:seriesId/read-up-to", async (c) => {
      const b = await body<{ chapters?: Chapter[]; chapterId?: string }>(c);
      if (!b?.chapters || !b.chapterId) return c.json({ error: "chapters and chapterId are required" }, 400);
      const bridgeId = c.req.param("bridgeId");
      const seriesId = c.req.param("seriesId");
      return withCollectedSeries(c, () => runtime!.markReadUpTo(bridgeId, seriesId, b.chapters!, b.chapterId!));
    });

    // Groups
    app.get("/library/groups", async (c) => c.json(await lib.listGroups()));

    app.post("/library/groups", async (c) => {
      const b = await body<{ memberKeys?: string[]; primaryKey?: string }>(c);
      if (!b?.memberKeys || !b.primaryKey) return c.json({ error: "memberKeys and primaryKey are required" }, 400);
      try { return c.json(await lib.createGroup(b.memberKeys, b.primaryKey), 201); }
      catch (e) { return c.json({ error: e instanceof Error ? e.message : String(e) }, 400); }
    });

    app.delete("/library/groups/:id", async (c) => {
      const groups = await lib.listGroups();
      const group = groups.find((g) => g.id === c.req.param("id"));
      if (!group) return c.json({ error: "group not found" }, 404);
      for (const key of group.memberKeys) await lib.leaveGroup(key);
      return c.json({ ok: true });
    });

    app.put("/library/groups/:id/primary", async (c) => {
      const b = await body<{ primaryKey?: string }>(c);
      if (!b?.primaryKey) return c.json({ error: "primaryKey is required" }, 400);
      try { await lib.setPrimarySource(c.req.param("id"), b.primaryKey); return c.json({ ok: true }); }
      catch (e) { return c.json({ error: e instanceof Error ? e.message : String(e) }, 404); }
    });

    app.post("/library/collected/series/:bridgeId/:seriesId/join-group", async (c) => {
      const b = await body<{ groupId?: string }>(c);
      if (!b?.groupId) return c.json({ error: "groupId is required" }, 400);
      try { await lib.joinGroup(b.groupId, keyOf(c)); return c.json({ ok: true }); }
      catch (e) { return c.json({ error: e instanceof Error ? e.message : String(e) }, 400); }
    });

    app.delete("/library/collected/series/:bridgeId/:seriesId/leave-group", async (c) => {
      await lib.leaveGroup(keyOf(c));
      return c.json({ ok: true });
    });

    app.post("/library/sync", async (c) => {
      const b = await body<{ force?: boolean; budgetMs?: number }>(c);
      return c.json(
        await runtime!.backgroundSync({
          ...(b?.force !== undefined ? { force: b.force } : {}),
          ...(b?.budgetMs !== undefined ? { budgetMs: b.budgetMs } : {}),
        }),
      );
    });

    // Activity feed — newly-detected chapters across the library (a "new chapters" news feed).
    // `?caughtUp=1` is the client's choice of feed, so it rides every request that reads or acts on one.
    const caughtUpOnly = (c: Context): { caughtUpOnly?: boolean } =>
      c.req.query("caughtUp") === "1" ? { caughtUpOnly: true } : {};
    app.get("/library/activity", async (c) => {
      const limit = c.req.query("limit");
      const unread = c.req.query("unread");
      return c.json(
        await lib.getActivity({
          ...(limit ? { limit: Number(limit) } : {}),
          ...(unread === "1" ? { unreadOnly: true } : {}),
          ...caughtUpOnly(c),
        }),
      );
    });
    app.get("/library/activity/count", async (c) => {
      const since = c.req.query("since");
      return c.json({ unread: await lib.unreadActivityCount(since ? Number(since) : undefined, caughtUpOnly(c)) });
    });
    app.delete("/library/activity", async (c) => {
      await lib.clearActivity();
      return c.json({ ok: true });
    });
    app.delete("/library/activity/:bridgeId/:seriesId", async (c) => {
      await lib.clearActivityForEntry(c.req.param("bridgeId"), c.req.param("seriesId"));
      return c.json({ ok: true });
    });
    // Mark one series' feed chapters read (the row's "mark read" action) — union mark-read that
    // leaves the resume pointer/history alone, unlike the per-chapter progress PUT.
    //
    // Routed through the runtime so it reaches trackers, like every other read-state route. The
    // `runtime ? … : lib` fallback (rather than the `runtime!` those routes use) is deliberate: this
    // route predates the runtime requirement, so a library-only host must keep its 200.
    app.post("/library/activity/:bridgeId/:seriesId/read", async (c) =>
      withCollectedSeries(c, () =>
        runtime
          ? runtime.markActivityRead(c.req.param("bridgeId"), c.req.param("seriesId"), caughtUpOnly(c))
          : lib.markActivityRead(c.req.param("bridgeId"), c.req.param("seriesId"), caughtUpOnly(c)),
      ),
    );

    // Tracker links — per-entry associations to external tracker services
    app.get("/library/collected/series/:bridgeId/:seriesId/tracker-links", async (c) =>
      c.json(await lib.listTrackerLinks(keyOf(c))),
    );

    app.post("/library/collected/series/:bridgeId/:seriesId/tracker-links", async (c) => {
      const b = await body<{ trackerId?: string; externalId?: string | number }>(c);
      if (!b?.trackerId || b.externalId === undefined) {
        return c.json({ error: "trackerId and externalId are required" }, 400);
      }
      return withCollectedSeries(c, () =>
        runtime!.linkTracker(c.req.param("bridgeId"), c.req.param("seriesId"), b.trackerId!, b.externalId!),
      );
    });

    app.delete("/library/collected/series/:bridgeId/:seriesId/tracker-links/:trackerId", async (c) => {
      await lib.unlinkTracker(keyOf(c), c.req.param("trackerId"));
      return c.json({ ok: true });
    });

    // One-way sync of one entry's link with its tracker (manual "Sync" action on a single row):
    // local progress is pushed when it leads; the tracker's own state is recorded on the link but
    // never applied to local read flags — see `syncEntryWithTracker`.
    app.post("/library/collected/series/:bridgeId/:seriesId/tracker-links/:trackerId/sync", async (c) => {
      try {
        return c.json(
          await runtime!.syncEntryWithTracker(c.req.param("bridgeId"), c.req.param("seriesId"), c.req.param("trackerId")),
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return c.json({ error: msg }, msg.includes("no ") && msg.includes("link") ? 404 : 400);
      }
    });

    // Bridge preferences — per-bridge user settings (e.g. disable tracker sync)
    app.get("/library/bridges/:bridgeId/prefs", async (c) =>
      c.json(await lib.getBridgePrefs(c.req.param("bridgeId"))),
    );

    app.put("/library/bridges/:bridgeId/prefs", async (c) => {
      const b = await body<{ trackersDisabled?: boolean; historyDisabled?: boolean }>(c);
      const update: { trackersDisabled?: boolean; historyDisabled?: boolean } = {};
      if (typeof b?.trackersDisabled === "boolean") update.trackersDisabled = b.trackersDisabled;
      if (typeof b?.historyDisabled === "boolean") update.historyDisabled = b.historyDisabled;
      if (Object.keys(update).length === 0) {
        return c.json({ error: "trackersDisabled or historyDisabled (boolean) is required" }, 400);
      }
      await lib.setBridgePrefs(c.req.param("bridgeId"), update);
      return c.json({ ok: true });
    });
  }

  // ── Downloads endpoints ────────────────────────────────────────────────────────
  // Mounted only when a Downloads service is provided. These manage the offline-download MANIFEST
  // (which chapters/pages are downloaded, their state and byte sizes). Who owns the bytes depends on
  // `opts.downloadEngine`: with an engine the HOST fetches/stores/serves them (and enqueue may omit
  // the page list — the router resolves it via the bridge); without one they stay a client concern
  // (the client fetches bytes, reports them via `recordPage`, and unlinks the paths deletes return).

  const downloads = opts.downloads;
  const dlEngine = opts.downloadEngine;
  if (downloads) {
    const dlKeyOf = (c: { req: { param: (k: string) => string } }) =>
      entryKey(c.req.param("bridgeId"), c.req.param("seriesId"));

    // Storage-usage tree (total bytes + series → chapters breakdown) for the Downloads screen. When
    // this host owns the bytes, the blob root's ACTUAL size rides along so clients can show true
    // host-side usage (and a gap versus the manifest total surfaces orphaned blobs).
    app.get("/downloads", async (c) => {
      const usage = await downloads.getStorageUsage();
      const diskBytes = await dlEngine?.blobs.usage?.().catch(() => undefined);
      return c.json(diskBytes !== undefined ? { ...usage, diskBytes } : usage);
    });

    // Chapters still needing bytes (the work queue a client drains).
    app.get("/downloads/pending", async (c) => c.json(await downloads.pendingChapters()));

    // Download preferences (wifiOnly / background).
    app.get("/downloads/prefs", async (c) => c.json(await downloads.getPrefs()));
    app.put("/downloads/prefs", async (c) => {
      const b = await body<{ wifiOnly?: boolean; background?: boolean }>(c);
      const current = await downloads.getPrefs();
      return c.json(
        await downloads.setPrefs({
          wifiOnly: typeof b?.wifiOnly === "boolean" ? b.wifiOnly : current.wifiOnly,
          background: typeof b?.background === "boolean" ? b.background : current.background,
        }),
      );
    });

    // One series' manifest (snapshot + its chapters).
    app.get("/downloads/entries/:bridgeId/:seriesId", async (c) => {
      const key = dlKeyOf(c);
      const series = await downloads.getSeries(key);
      if (!series) return c.json({ error: "series not downloaded" }, 404);
      const chapters = (await downloads.getStorageUsage()).bySeries.find(
        (s) => entryKey(s.bridgeId, s.seriesId) === key,
      )?.chapters;
      return c.json({ series, chapters: chapters ?? [] });
    });

    // Enqueue a chapter for download: body carries the series snapshot, chapter meta, and — in
    // manifest-only mode — the page list. With an engine the pages are optional: the chapter is
    // recorded `queued` with its pages UNRESOLVED (a pure store write, so the response is instant
    // and the intent is durable), and the engine resolves the page list via its own bridge when the
    // drain picks the chapter up. A resolution failure surfaces as a `failed` (retryable) chapter.
    // `onlyPages` downloads just those page indexes (a partial chapter — one saved page, say).
    app.post("/downloads/entries/:bridgeId/:seriesId/chapters/:chapterId", async (c) => {
      const b = await body<{
        title?: string; thumbnailUrl?: string; author?: string;
        chapterName?: string; number?: number; languageCode?: string;
        pages?: DownloadPageInput[];
        onlyPages?: unknown;
      }>(c);
      if (!b?.title || (!b.pages && !dlEngine)) return c.json({ error: "title and pages are required" }, 400);
      const onlyPages = b.onlyPages;
      if (
        onlyPages !== undefined &&
        !(Array.isArray(onlyPages) && onlyPages.length > 0 && onlyPages.every((i) => Number.isInteger(i) && i >= 0))
      ) {
        return c.json({ error: "onlyPages must be a non-empty list of page indexes" }, 400);
      }
      const enqueueOpts = onlyPages ? { onlyPages: onlyPages as number[] } : undefined;
      const snap: DownloadSeriesSnapshot = {
        bridgeId: c.req.param("bridgeId"),
        seriesId: c.req.param("seriesId"),
        title: b.title,
        ...(b.thumbnailUrl !== undefined && { thumbnailUrl: b.thumbnailUrl }),
        ...(b.author !== undefined && { author: b.author }),
      };
      const meta: DownloadChapterMeta = {
        chapterId: c.req.param("chapterId"),
        ...(b.chapterName !== undefined && { chapterName: b.chapterName }),
        ...(b.number !== undefined && { number: b.number }),
        ...(b.languageCode !== undefined && { languageCode: b.languageCode }),
      };
      try {
        const chapter = dlEngine
          ? await dlEngine.enqueue(snap, meta, b.pages, enqueueOpts)
          : await downloads.enqueueChapter(snap, meta, b.pages, enqueueOpts);
        return c.json(chapter, 201);
      } catch (e) {
        // A delete can race a bulk collection's enqueues — answer with a clean conflict instead of
        // letting the store error surface as a bare 500.
        const msg = e instanceof Error ? e.message : String(e);
        return c.json({ error: msg }, msg.includes("not downloaded") ? 409 : 500);
      }
    });

    // Bulk enqueue (engine only): land a whole series' worth of chapters in ONE request. Each
    // chapter is a lazy manifest write (pages resolve at download time), so a 300-chapter queue
    // lands atomically in well under a second — closing the client mid-collection can no longer
    // strand the tail of a bulk download. Without an engine there is nobody to resolve pages, so
    // the route isn't mounted (manifest-only clients must send pages per chapter).
    if (dlEngine) {
      app.post("/downloads/entries/:bridgeId/:seriesId/chapters", async (c) => {
        const b = await body<{
          title?: string; thumbnailUrl?: string; author?: string;
          chapters?: { chapterId?: string; chapterName?: string; number?: number; languageCode?: string }[];
        }>(c);
        const chapters = b?.chapters?.filter((ch) => typeof ch?.chapterId === "string" && ch.chapterId.length > 0);
        if (!b?.title || !chapters || chapters.length === 0) {
          return c.json({ error: "title and a non-empty chapters array are required" }, 400);
        }
        const snap: DownloadSeriesSnapshot = {
          bridgeId: c.req.param("bridgeId"),
          seriesId: c.req.param("seriesId"),
          title: b.title,
          ...(b.thumbnailUrl !== undefined && { thumbnailUrl: b.thumbnailUrl }),
          ...(b.author !== undefined && { author: b.author }),
        };
        const metas: DownloadChapterMeta[] = chapters.map((ch) => ({
          chapterId: ch.chapterId!,
          ...(ch.chapterName !== undefined && { chapterName: ch.chapterName }),
          ...(ch.number !== undefined && { number: ch.number }),
          ...(ch.languageCode !== undefined && { languageCode: ch.languageCode }),
        }));
        // One engine call: the whole batch lands with a single event + kick, so observers refetch
        // once and see the full queue at once (per-chapter enqueues read as a slow count-up).
        return c.json({ chapters: await dlEngine.enqueueMany(snap, metas) }, 201);
      });
    }

    // Record one page's downloaded bytes (client writes the blob, then reports its file + size).
    app.post("/downloads/entries/:bridgeId/:seriesId/chapters/:chapterId/pages/:index", async (c) => {
      const b = await body<{ file?: string; bytes?: number }>(c);
      if (typeof b?.file !== "string" || typeof b.bytes !== "number") {
        return c.json({ error: "file (string) and bytes (number) are required" }, 400);
      }
      return withDownloadsEntry(c, () =>
        downloads.recordPage(dlKeyOf(c), c.req.param("chapterId"), Number(c.req.param("index")), b.file!, b.bytes!),
      );
    });

    // Mark one page failed (the client gave up fetching it) — surfaces the chapter as `failed`.
    app.post("/downloads/entries/:bridgeId/:seriesId/chapters/:chapterId/pages/:index/fail", async (c) =>
      withDownloadsEntry(c, () =>
        downloads.failPage(dlKeyOf(c), c.req.param("chapterId"), Number(c.req.param("index"))),
      ),
    );

    // The ordered page list (manifest) for a chapter — the offline page-LIST fallback.
    app.get("/downloads/entries/:bridgeId/:seriesId/chapters/:chapterId/pages", async (c) =>
      c.json(await downloads.getManifestPages(dlKeyOf(c), c.req.param("chapterId"))),
    );

    // Re-queue the missing pages of a partial/failed chapter (resumable retry). With an engine the
    // retry also kicks the drain, so the missing bytes start landing immediately.
    app.post("/downloads/entries/:bridgeId/:seriesId/chapters/:chapterId/requeue", async (c) =>
      withDownloadsEntry(c, () =>
        dlEngine
          ? dlEngine.retryChapter(dlKeyOf(c), c.req.param("chapterId"))
          : downloads.requeueMissing(dlKeyOf(c), c.req.param("chapterId")),
      ),
    );

    // Pause (cancel) / resume — chapter and whole-series. Pausing keeps the bytes already fetched.
    // Engine variants also flag/clear the in-flight cancellation markers and kick the drain on resume.
    app.post("/downloads/entries/:bridgeId/:seriesId/chapters/:chapterId/pause", async (c) =>
      withDownloadsEntry(c, () =>
        dlEngine
          ? dlEngine.pauseChapter(dlKeyOf(c), c.req.param("chapterId"))
          : downloads.pauseChapter(dlKeyOf(c), c.req.param("chapterId")),
      ),
    );
    app.post("/downloads/entries/:bridgeId/:seriesId/chapters/:chapterId/resume", async (c) =>
      withDownloadsEntry(c, () =>
        dlEngine
          ? dlEngine.resumeChapter(dlKeyOf(c), c.req.param("chapterId"))
          : downloads.resumeChapter(dlKeyOf(c), c.req.param("chapterId")),
      ),
    );
    app.post("/downloads/entries/:bridgeId/:seriesId/pause", async (c) =>
      withDownloadsEntry(c, () => (dlEngine ? dlEngine.pauseSeries(dlKeyOf(c)) : downloads.pauseSeries(dlKeyOf(c)))),
    );
    app.post("/downloads/entries/:bridgeId/:seriesId/resume", async (c) =>
      withDownloadsEntry(c, () => (dlEngine ? dlEngine.resumeSeries(dlKeyOf(c)) : downloads.resumeSeries(dlKeyOf(c)))),
    );

    // Deletion. With an engine the HOST unlinks the blobs itself and returns `{ files: [] }` (shape
    // kept for client back-compat); manifest-only mode returns the paths for the client to remove.
    app.delete("/downloads/entries/:bridgeId/:seriesId/chapters/:chapterId", async (c) => {
      if (dlEngine) {
        await dlEngine.deleteChapter(dlKeyOf(c), c.req.param("chapterId"));
        return c.json({ files: [] });
      }
      return c.json({ files: await downloads.deleteChapter(dlKeyOf(c), c.req.param("chapterId")) });
    });
    app.delete("/downloads/entries/:bridgeId/:seriesId", async (c) => {
      if (dlEngine) {
        await dlEngine.deleteSeries(dlKeyOf(c));
        return c.json({ files: [] });
      }
      return c.json({ files: await downloads.deleteSeries(dlKeyOf(c)) });
    });
    app.delete("/downloads", async (c) => {
      if (dlEngine) {
        await dlEngine.deleteAll();
        return c.json({ files: [] });
      }
      return c.json({ files: await downloads.deleteAll() });
    });

    // ── Engine-only routes: served bytes + live progress ─────────────────────────

    // The downloaded bytes for one page, straight from the host's blob store. Identity-keyed
    // (bridge/series/chapter/index — never the expiring source URL) and immutable once complete, so
    // clients can cache aggressively.
    const blobs = dlEngine?.blobs;
    if (dlEngine && blobs?.read) {
      app.get("/downloads/entries/:bridgeId/:seriesId/chapters/:chapterId/pages/:index/file", async (c) => {
        const page = await downloads.localPageFor(
          c.req.param("bridgeId"),
          c.req.param("seriesId"),
          c.req.param("chapterId"),
          Number(c.req.param("index")),
        );
        if (!page) return c.json({ error: "page not downloaded" }, 404);
        const file = page.file;
        const data = await blobs.read!(file);
        if (!data) return c.json({ error: "blob missing" }, 404);
        // Cast: DOM's BodyInit typing lags Uint8Array<ArrayBufferLike> (this file also typechecks
        // under comical-app's DOM lib, where `BodyInit` itself isn't a global under Bun's types —
        // so cast to a member type both libs accept). Every runtime takes the bytes directly.
        const headers: Record<string, string> = {
          "Content-Type": contentTypeFor(file),
          "Cache-Control": "public, max-age=31536000, immutable",
        };
        if (page.layout) headers[PAGE_LAYOUT_HEADER] = encodePageLayout(page.layout);
        return new Response(data as unknown as ArrayBuffer, { headers });
      });
    }

    // Live progress stream (SSE): every engine event, JSON-encoded, with a keepalive ping. No replay —
    // a (re)connecting client refetches state via the GET routes; the stream only carries deltas.
    // NEVER requested through the embedded in-process transport (it buffers whole responses); embedded
    // clients subscribe to the engine object directly.
    if (dlEngine) {
      app.get("/downloads/events", (c) =>
        streamSSE(c, async (stream) => {
          const unsub = dlEngine.subscribe((e) => {
            void stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
          });
          stream.onAbort(() => unsub());
          // Write a hello ping IMMEDIATELY: some servers (Bun) don't flush the response headers
          // until the first body byte, so a silent stream leaves the client's fetch() hanging —
          // and Bun.serve's default 10s idleTimeout then resets the connection. The same timeout
          // is why the keepalive ping stays under 10s.
          await stream.writeSSE({ event: "ping", data: "" });
          while (!stream.aborted) {
            await stream.sleep(8_000);
            if (stream.aborted) break;
            await stream.writeSSE({ event: "ping", data: "" });
          }
        }),
      );
    }
  }

  // ── Tracker endpoints ─────────────────────────────────────────────────────────
  // Mounted only when a TrackerManager is provided.

  if (trackerMgr) {
    app.get("/trackers", async (c) => c.json(await trackerMgr.list()));

    app.get("/trackers/:id/settings", async (c) => {
      const id = c.req.param("id");
      try {
        const tracker = await trackerMgr.get(id);
        const settings = tracker.getSettings?.() ?? [];
        const stored = await trackerMgr.storedSettings(id);
        const secretKeys = new Set(settings.filter(isSecretSetting).map((d) => d.key));
        const values: Record<string, SettingValue> = {};
        const secretsSet: string[] = [];
        for (const [k, v] of Object.entries(stored)) {
          if (secretKeys.has(k)) { if (v !== undefined && v !== "") secretsSet.push(k); }
          else values[k] = v;
        }
        return c.json({ info: tracker.info, settings: redactSettingSecrets(settings), values, secretsSet });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return c.json({ error: msg }, msg.includes("not found") ? 404 : 500);
      }
    });

    app.put("/trackers/:id/settings", async (c) => {
      const id = c.req.param("id");
      let b: Record<string, SettingValue>;
      try { b = await c.req.json<Record<string, SettingValue>>(); }
      catch { return c.json({ error: "invalid JSON" }, 400); }
      try {
        // For oauth-pin fields with an exchange config, swap the authorization code for a token.
        const tracker = await trackerMgr.get(id).catch(() => null);
        if (tracker) {
          const descriptors = tracker.getSettings?.() ?? [];
          for (const d of descriptors) {
            if (d.type !== "oauth-pin" || !d.exchange) continue;
            const code = b[d.key];
            if (typeof code !== "string" || !code) continue;
            const { url, clientId, clientSecret, redirectUri } = d.exchange;
            const resp = await fetch(url, {
              method: "POST",
              headers: { "Content-Type": "application/json", Accept: "application/json" },
              body: JSON.stringify({ grant_type: "authorization_code", client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code }),
            });
            if (!resp.ok) return c.json({ error: `OAuth exchange failed: ${resp.status} ${resp.statusText}` }, 502);
            const data = await resp.json() as { access_token?: string; refresh_token?: string; expires_in?: number };
            if (!data.access_token) return c.json({ error: "OAuth exchange returned no access_token" }, 502);
            // Store as a blob so the refresh token and expiry survive restarts.
            const blob: Record<string, unknown> = { access: data.access_token };
            if (data.refresh_token) blob.refresh = data.refresh_token;
            if (data.expires_in) blob.expiresAt = Date.now() + data.expires_in * 1000;
            b[d.key] = JSON.stringify(blob);
          }
        }
        const updated = await trackerMgr.updateSettings(id, b);
        return c.json({ settings: updated });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return c.json({ error: msg }, msg.includes("not found") ? 404 : 500);
      }
    });

    app.post("/trackers/:id/oauth-start", async (c) => {
      const trackerId = c.req.param("id");
      const b = await body<{ key?: string; settings?: Record<string, string>; returnTo?: string }>(c);
      if (!b?.key) return c.json({ error: "key required" }, 400);
      if (b.returnTo !== undefined && !OAUTH_RETURN_TO.test(b.returnTo)) {
        return c.json({ error: "returnTo must be a short lowercase tag" }, 400);
      }
      try {
        const tracker = await trackerMgr.get(trackerId);
        const desc = (tracker.getSettings?.() ?? []).find((d) => d.key === b.key);
        if (!desc || desc.type !== "oauth-callback") return c.json({ error: "not an oauth-callback field" }, 400);

        const stored = await trackerMgr.storedSettings(trackerId);
        const resolve = (key?: string, fallback?: string) =>
          key ? String(b.settings?.[key] ?? stored[key] ?? "") : (fallback ?? "");
        const clientId = resolve(desc.exchange.clientIdKey, desc.exchange.clientId);
        if (!clientId) return c.json({ error: "client_id not configured — save settings first" }, 400);
        const clientSecret = resolve(desc.exchange.clientSecretKey, desc.exchange.clientSecret);
        const redirectUri = opts.oauthRedirectUrl ?? desc.exchange.redirectUri;
        if (!redirectUri) return c.json({ error: "tracker declares no redirect URI for this field" }, 400);

        const nonce = crypto.randomUUID().replace(/-/g, "");
        const state = b.returnTo ? `${b.returnTo}:${nonce}` : nonce;
        let codeVerifier = "";
        if (desc.exchange.pkce) {
          const bytes = new Uint8Array(32);
          crypto.getRandomValues(bytes);
          codeVerifier = btoa(String.fromCharCode(...bytes))
            .replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "").slice(0, 43);
        }

        const authUrl = desc.authUrlTemplate
          .replace("{clientId}", encodeURIComponent(clientId))
          .replace("{pkce}", encodeURIComponent(codeVerifier))
          .replace("{callbackUrl}", encodeURIComponent(redirectUri))
          .replace("{state}", encodeURIComponent(state));

        // Prune stale entries then register this one.
        for (const [s, p] of pendingOAuth) { if (p.expiresAt < Date.now()) pendingOAuth.delete(s); }
        const pending: PendingOAuth = {
          trackerId, settingKey: b.key, clientId, codeVerifier, redirectUri,
          exchangeUrl: desc.exchange.url,
          expiresAt: Date.now() + 10 * 60 * 1000,
        };
        if (clientSecret) pending.clientSecret = clientSecret;
        if (desc.exchange.refreshUrl) pending.refreshUrl = desc.exchange.refreshUrl;
        pendingOAuth.set(state, pending);

        return c.json({ authUrl });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return c.json({ error: msg }, msg.includes("not found") ? 404 : 500);
      }
    });

    app.get("/oauth/callback", async (c) => {
      const code = c.req.query("code");
      const state = c.req.query("state");
      const htmlErr = (msg: string, status = 400) =>
        c.html(`<!DOCTYPE html><html><body><h2>OAuth error</h2><pre>${msg.replace(/</g, "&lt;")}</pre></body></html>`, status as 400 | 500 | 502);

      if (!code || !state) return htmlErr("Missing code or state parameter.");
      const pending = pendingOAuth.get(state);
      if (!pending || pending.expiresAt < Date.now()) { pendingOAuth.delete(state); return htmlErr("Expired or unknown state — please try connecting again."); }
      pendingOAuth.delete(state);

      const params: Record<string, string> = {
        grant_type: "authorization_code",
        client_id: pending.clientId,
        code,
        redirect_uri: pending.redirectUri,
      };
      if (pending.clientSecret) params.client_secret = pending.clientSecret;
      if (pending.codeVerifier) params.code_verifier = pending.codeVerifier;

      try {
        const resp = await fetch(pending.exchangeUrl, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams(params).toString(),
        });
        if (!resp.ok) { const t = await resp.text(); return htmlErr(`Exchange failed (${resp.status}): ${t}`, 502); }
        const data = await resp.json() as { access_token?: string; refresh_token?: string; expires_in?: number };
        if (!data.access_token) return htmlErr("Exchange response missing access_token.", 502);

        const blob: Record<string, unknown> = { access: data.access_token };
        if (data.refresh_token) blob.refresh = data.refresh_token;
        if (data.expires_in) blob.expiresAt = Date.now() + data.expires_in * 1000;
        await trackerMgr.updateSettings(pending.trackerId, { [pending.settingKey]: JSON.stringify(blob) });

        return c.html(`<!DOCTYPE html><html><head><title>Connected</title></head><body>
          <h2>&#10003; Connected!</h2><p>You can close this tab and return to Comical.</p>
          <script>if(window.opener)window.opener.postMessage({type:'comical-oauth-complete'},'*');window.close();</script>
          </body></html>`);
      } catch (e) {
        return htmlErr(e instanceof Error ? e.message : String(e), 500);
      }
    });

    app.get("/trackers/:id/search", async (c) => {
      const id = c.req.param("id");
      const q = c.req.query("q") ?? "";
      const cursor = cursorParam(c);
      if (typeof cursor === "object") return c.json({ error: "cursor too long" }, 400);
      try {
        return c.json(await runtime!.searchTracker(id, q, cursor));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return c.json({ error: msg }, msg.includes("not found") ? 404 : 400);
      }
    });
  }

  // ── M4 Registry endpoints ──────────────────────────────────────────────────

  const reg = opts.registry;
  if (reg) {
    // List registries the user has added.
    app.get("/registries", async (c) => {
      return c.json(await reg.list());
    });

    // Add a registry by URL (GitHub link or any static URL).
    app.post("/registries", async (c) => {
      let body: { url: string; requireSignature?: boolean };
      try { body = await c.req.json(); } catch { return c.json({ error: "invalid JSON" }, 400); }
      if (!body.url) return c.json({ error: "url is required" }, 400);
      try {
        const addOpts: Parameters<typeof reg.add>[1] = {};
        if (body.requireSignature !== undefined) addOpts.requireSignature = body.requireSignature;
        const added = await reg.add(body.url, addOpts);
        return c.json(added, 201);
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    });

    // Remove a registry. What it installed stays installed and keeps working; it just can't update.
    app.delete("/registries/:encodedUrl", async (c) => {
      const url = decodeURIComponent(c.req.param("encodedUrl"));
      await reg.remove(url);
      manager.refresh();
      trackerMgr?.refresh?.();
      return c.json({ ok: true });
    });

    // Browse bridges available in a specific registry.
    app.get("/registries/:encodedUrl/bridges", async (c) => {
      const url = decodeURIComponent(c.req.param("encodedUrl"));
      try {
        return c.json(await reg.browse(url));
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    });

    // Browse all bridges across all registries.
    app.get("/registry/bridges", async (c) => {
      return c.json(await reg.browseAll());
    });

    // Install a bridge from a registry.
    app.post("/registries/:encodedUrl/bridges/:id/install", async (c) => {
      const registryUrl = decodeURIComponent(c.req.param("encodedUrl"));
      const bridgeId = c.req.param("id");
      try {
        const result = await reg.install(registryUrl, bridgeId);
        manager.invalidate(bridgeId);
        return c.json(result, 201);
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    });

    // Update an installed bridge to its latest registry version (manual only).
    app.post("/bridges/:id/update", async (c) => {
      const bridgeId = c.req.param("id");
      try {
        const result = await reg.update(bridgeId);
        manager.invalidate(bridgeId);
        return c.json(result);
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    });

    // Uninstall a bridge installed from a registry.
    app.delete("/bridges/:id", async (c) => {
      const bridgeId = c.req.param("id");
      await reg.uninstall(bridgeId);
      manager.invalidate(bridgeId);
      return c.json({ ok: true });
    });

    // Check for available updates across all installed registry bridges.
    app.get("/registry/updates", async (c) => {
      return c.json(await reg.checkUpdates());
    });

    // ── Registry moves ──────────────────────────────────────────────────────
    // A move claim the client couldn't verify by key continuity surfaces as `pendingMove` /
    // `pendingAdoption` on the saved registry (see GET /registries). These apply the user's answer.

    // Follow a held `movedTo`: repoint the registry and everything installed from it.
    app.post("/registries/:encodedUrl/confirm-move", async (c) => {
      const url = decodeURIComponent(c.req.param("encodedUrl"));
      try {
        const movedTo = await reg.confirmMove(url);
        manager.refresh();
        trackerMgr?.refresh?.();
        return c.json({ url: movedTo });
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    });

    // Drop a held `movedTo` without following it.
    app.post("/registries/:encodedUrl/dismiss-move", async (c) => {
      await reg.dismissMove(decodeURIComponent(c.req.param("encodedUrl")));
      return c.json({ ok: true });
    });

    // Accept one of a registry's `movedFrom` claims: adopt that predecessor's installs.
    app.post("/registries/:encodedUrl/adopt", async (c) => {
      const url = decodeURIComponent(c.req.param("encodedUrl"));
      let body: { url?: string };
      try { body = await c.req.json(); } catch { return c.json({ error: "invalid JSON" }, 400); }
      if (!body.url) return c.json({ error: "url is required" }, 400);
      try {
        await reg.confirmAdoption(url, body.url);
        manager.refresh();
        trackerMgr?.refresh?.();
        return c.json({ ok: true });
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    });

    // ── Tracker registry endpoints ──────────────────────────────────────────

    // Browse all trackers across all added registries.
    app.get("/registry/trackers", async (c) => {
      return c.json(await reg.browseAllTrackers());
    });

    // Browse trackers in a specific registry.
    app.get("/registries/:encodedUrl/trackers", async (c) => {
      const url = decodeURIComponent(c.req.param("encodedUrl"));
      try {
        return c.json(await reg.browseTrackers(url));
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    });

    // Install a tracker from a registry.
    app.post("/registries/:encodedUrl/trackers/:id/install", async (c) => {
      const registryUrl = decodeURIComponent(c.req.param("encodedUrl"));
      const trackerId = c.req.param("id");
      try {
        const result = await reg.installTracker(registryUrl, trackerId);
        trackerMgr?.invalidate(trackerId);
        return c.json(result, 201);
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    });

    // Update a tracker to its latest registry version.
    app.post("/trackers/:id/update", async (c) => {
      const trackerId = c.req.param("id");
      try {
        const result = await reg.updateTracker(trackerId);
        trackerMgr?.invalidate(trackerId);
        return c.json(result);
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    });

    // Uninstall a registry-installed tracker.
    app.delete("/trackers/:id", async (c) => {
      const trackerId = c.req.param("id");
      await reg.uninstallTracker(trackerId);
      trackerMgr?.invalidate(trackerId);
      return c.json({ ok: true });
    });

    // Check for available tracker updates.
    app.get("/registry/tracker-updates", async (c) => {
      return c.json(await reg.checkTrackerUpdates());
    });
  }

  return app;
}

// ── Helper ───────────────────────────────────────────────────────────────────

async function withBridge(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  fn: (bridge: Awaited<ReturnType<BridgeProvider["get"]>>) => Promise<Response>,
): Promise<Response> {
  const id = c.req.param("id") as string;
  try {
    const bridge = await (c.get("manager") as BridgeProvider).get(id);
    // `await` so a handler's async rejection (e.g. a bridge throwing "auth required") is caught
    // here and returned as a clean JSON error rather than a bare 500.
    return await fn(bridge);
  } catch (e) {
    return bridgeErrorResponse(c, e);
  }
}

/** A bridge failure as a JSON error response: 410 gone, 401 signed out, 404 missing bridge, 429 throttled, else 500. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
/** What a client posts after a web check: the site's cookies, and the User-Agent the check ran with. */
interface CookieImport {
  url: string;
  userAgent?: string;
  cookies: { name: string; value: string; domain?: string; path?: string; expires?: number }[];
  /** Values the check read from the page's localStorage, by key (`Challenge.storage`). */
  values?: Record<string, string>;
}

/** The body as a {@link CookieImport}, or a list of what's wrong with it. */
function parseCookieImport(body: unknown): { ok: true; data: CookieImport } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
  if (!str(b.url, 4096) || !/^https?:\/\//i.test(b.url as string)) issues.push("url must be an http(s) URL");
  if (b.userAgent !== undefined && (!str(b.userAgent, 1024) || !(b.userAgent as string))) issues.push("userAgent must be a non-empty string");
  if (!Array.isArray(b.cookies) || b.cookies.length > 200) issues.push("cookies must be a list of at most 200");
  const cookies: CookieImport["cookies"] = [];
  for (const [i, raw] of (Array.isArray(b.cookies) ? b.cookies : []).entries()) {
    const c = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    if (!str(c.name, 256) || !(c.name as string) || !str(c.value, 8192)) {
      issues.push(`cookies[${i}] needs a name and a value`);
      continue;
    }
    if (c.domain !== undefined && (!str(c.domain, 253) || !(c.domain as string))) issues.push(`cookies[${i}].domain is invalid`);
    if (c.path !== undefined && (!str(c.path, 1024) || !(c.path as string).startsWith("/"))) issues.push(`cookies[${i}].path must start with /`);
    if (c.expires !== undefined && !(typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0)) issues.push(`cookies[${i}].expires must be epoch ms`);
    const cookie: CookieImport["cookies"][number] = { name: c.name as string, value: c.value as string };
    if (typeof c.domain === "string") cookie.domain = c.domain;
    if (typeof c.path === "string") cookie.path = c.path;
    if (typeof c.expires === "number") cookie.expires = c.expires;
    cookies.push(cookie);
  }
  let values: Record<string, string> | undefined;
  if (b.values !== undefined) {
    const entries = typeof b.values === "object" && b.values !== null && !Array.isArray(b.values) ? Object.entries(b.values) : null;
    if (!entries || entries.length > 20) issues.push("values must be an object of at most 20 entries");
    else {
      values = {};
      for (const [k, v] of entries) {
        if (!k || k.length > 256 || !str(v, 16384)) issues.push(`values.${k.slice(0, 64)} must be a string`);
        else values[k] = v as string;
      }
    }
  }
  if (issues.length) return { ok: false, issues };
  const data: CookieImport = { url: b.url as string, cookies };
  if (typeof b.userAgent === "string") data.userAgent = b.userAgent;
  if (values && Object.keys(values).length) data.values = values;
  return { ok: true, data };
}

/** An image request that met an anti-bot check: the same 403 a bridge call answers, so a client can offer the check. */
function imageChallenge(url: string, userAgent: string | null): Response {
  const message = challengeMessage(userAgent ? { url, userAgent } : { url });
  const challenge = parseChallenge(message);
  return new Response(JSON.stringify({ error: message, challenge }), {
    status: 403,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function bridgeErrorResponse(c: any, e: unknown): Response {
  const msg = e instanceof Error ? e.message : String(e);
  // The source says the series no longer exists (see `seriesGoneMessage`) — checked before the
  // "not found" sniff below, which means a missing BRIDGE, not a missing series.
  const gone = parseSeriesGone(msg);
  if (gone) return c.json({ error: msg, gone }, 410);
  // Nobody is signed in, or the session ended (see `loginRequiredMessage`): name the setting that
  // fixes it, so a client can send the user there.
  const loginRequired = parseLoginRequired(msg);
  if (loginRequired) return c.json({ error: msg, loginRequired }, 401);
  // The site answered with an anti-bot check a person has to pass (see `challengeMessage`): say
  // where and with which User-Agent, so a client can open it in a web view and import the cookies.
  // Before the rate-limited check: a call made while a check is pending may carry both.
  const challenge = parseChallenge(msg);
  if (challenge) return c.json({ error: msg, challenge }, 403);
  if (msg.includes("not found")) return c.json({ error: msg }, 404);
  // The source is throttling or has blocked us (see `rateLimitedMessage`): answer 429 with when to
  // come back, so clients and the download engine back off instead of retrying into it.
  const limited = parseRateLimited(msg);
  if (limited) {
    return c.json({ error: msg }, 429, { "Retry-After": String(Math.ceil(limited.retryAfterMs / 1000)) });
  }
  return c.json({ error: msg }, 500);
}

/** Run a library mutation, mapping a missing-entry error to 404 and a void result to `{ ok: true }`. */
async function withCollectedSeries(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  fn: () => Promise<unknown>,
): Promise<Response> {
  try {
    const result = await fn();
    return c.json(result === undefined ? { ok: true } : result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = msg.includes("not collected") || msg.includes("not found") ? 404 : 500;
    return c.json({ error: msg }, code);
  }
}

/** Run a downloads mutation, mapping a missing-series/chapter error to 404 and a void result to `{ ok: true }`. */
async function withDownloadsEntry(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  fn: () => Promise<unknown>,
): Promise<Response> {
  try {
    const result = await fn();
    return c.json(result === undefined ? { ok: true } : result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = msg.includes("not downloaded") || msg.includes("not found") ? 404 : 500;
    return c.json({ error: msg }, code);
  }
}

/** A client-sent cover aspect worth storing — anything else is dropped rather than rejected. */
function isAspect(v: unknown): v is number {
  return thumbnailAspectSchema.safeParse(v).success;
}

/** The persisted tag exclusions from a stored-settings map (reserved key, tolerant of bad shapes). */
function readExcludedTags(stored: Record<string, SettingValue>): string[] {
  const v = stored[EXCLUDED_TAGS_KEY];
  return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
}

/** The persisted max content rating from a stored-settings map ("" or anything invalid = no limit). */
function readMaxContentRating(stored: Record<string, SettingValue>): ContentRating | undefined {
  const v = stored[MAX_CONTENT_RATING_KEY];
  return v === "everyone" || v === "mature" || v === "adult" ? v : undefined;
}

/**
 * Redact entries whose `contentRating` exceeds the user's configured per-bridge ceiling — entirely
 * host-side, unlike `excludedTagsFor` (which the BRIDGE acts on): the rating already travels on the
 * item itself, so no request-time injection or bridge cooperation is needed to enforce it. A no-op
 * for bridges that don't advertise "content-rating" or have no ceiling configured. Mutates `items`
 * in place, matching `SeriesEntry.excluded`'s existing redacted-placeholder shape (neutral title, no
 * cover) used by tag exclusion.
 */
async function redactByContentRating(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  bridge: Awaited<ReturnType<BridgeProvider["get"]>>,
  items: SeriesEntry[],
): Promise<void> {
  if (!bridge.info.capabilities?.includes("content-rating")) return;
  const stored = await (c.get("manager") as BridgeProvider).storedSettings(bridge.info.id);
  const max = readMaxContentRating(stored);
  if (!max) return;
  const ceiling = CONTENT_RATING_ORDER[max];
  for (const item of items) {
    if (item.contentRating && CONTENT_RATING_ORDER[item.contentRating] > ceiling) {
      item.excluded = true;
      item.title = "Hidden";
      delete item.thumbnailUrl;
      delete item.thumbnailAspect;
      delete item.badges;
    }
  }
}

/**
 * Tag exclusions to inject for a content call — empty unless the bridge advertises `"exclude-tags"`,
 * so a non-capable bridge never sees them and the result path stays untouched.
 */
async function excludedTagsFor(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  bridge: Awaited<ReturnType<BridgeProvider["get"]>>,
): Promise<string[]> {
  if (!bridge.info.capabilities?.includes("exclude-tags")) return [];
  const stored = await (c.get("manager") as BridgeProvider).storedSettings(bridge.info.id);
  return readExcludedTags(stored);
}

/** The `{ reason }` of a 410 from {@link withBridge} — a bridge's `seriesGoneMessage` — else null. */
async function goneAnswer(res: Response): Promise<{ reason: string } | null> {
  if (res.status !== 410) return null;
  const body = (await res.clone().json().catch(() => null)) as { gone?: { reason?: unknown } } | null;
  return typeof body?.gone?.reason === "string" ? { reason: body.gone.reason } : null;
}

/** Like `withBridge`, but refuses to dispatch a content call to a bridge missing required settings. */
async function withContentBridge(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  fn: (bridge: Awaited<ReturnType<BridgeProvider["get"]>>) => Promise<Response>,
): Promise<Response> {
  const id = c.req.param("id") as string;
  const manager = c.get("manager") as BridgeProvider;
  try {
    await manager.get(id); // surface load/orphan/404 errors via withBridge's handling below
    const missing = await manager.missingRequired(id);
    if (missing.length > 0) {
      return c.json({ error: `bridge not configured: missing ${missing.join(", ")}` }, 400);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return c.json({ error: msg }, msg.includes("not found") ? 404 : 500);
  }
  return withBridge(c, fn);
}
