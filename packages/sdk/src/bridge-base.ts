/**
 * `BridgeBase` — the ergonomic foundation bridge authors extend. It captures the host
 * capabilities and exposes safe helpers (HTTP, HTML parsing via cheerio, URL resolution,
 * settings access) so a concrete bridge only implements the backend-specific parsing.
 *
 * A bridge module exports a factory; authors typically write:
 *
 *   class MyBridge extends BridgeBase { ... }
 *   export default defineBridge((host) => new MyBridge(host));
 */
import * as cheerio from "cheerio";
import { base64ToBytes } from "@comical/contract";
import type {
  Bridge,
  BridgeFactory,
  BridgeInfo,
  BridgeSeriesStatus,
  Chapter,
  CommentPage,
  CommentsRequest,
  HostCapabilities,
  HttpRequest,
  HttpResponse,
  LogCapability,
  Page,
  SeriesInfo,
  SeriesRevision,
  SettingValue,
  StorageCapability,
} from "@comical/contract";

export type CheerioRoot = cheerio.CheerioAPI;

/**
 * Base class for bridge authors. The optional `TSettings` type parameter — produced by
 * `InferSettings<typeof SETTINGS>` — types the settings accessors: `this.setting("baseUrl")` and
 * `this.requireSetting("baseUrl")` return the inferred value type, and `this.settings` is the
 * typed record. Untyped subclasses (`extends BridgeBase`) keep the loose `SettingValue` shape.
 */
export abstract class BridgeBase<
  TSettings extends Record<string, SettingValue> = Record<string, SettingValue>,
> implements Bridge {
  abstract readonly info: BridgeInfo;

  constructor(protected readonly host: HostCapabilities) {}

  protected get log(): LogCapability {
    return this.host.log;
  }

  protected get settings(): Readonly<Partial<TSettings>> {
    return this.host.settings as Readonly<Partial<TSettings>>;
  }

  /** Namespaced key/value storage — `storage.secure` for values worth extra protection. */
  protected get storage(): StorageCapability {
    return this.host.storage;
  }

  /**
   * The host's real platform User-Agent, when it has one to give — undefined if the host doesn't
   * report one, in which case a bridge should fall back to its own hardcoded default rather than
   * omitting the header. Kept in sync with what the host's own requests send (e.g. `/img-proxy`),
   * avoiding the drift that gets a source 403ing.
   */
  protected get userAgent(): string | undefined {
    return this.host.getDefaultUserAgent?.();
  }

  /** Read a user-supplied setting; returns undefined if unset. */
  protected setting<K extends keyof TSettings & string>(key: K): TSettings[K] | undefined {
    return this.host.settings[key] as TSettings[K] | undefined;
  }

  /** Read a setting that must be present (host guarantees required settings before content calls). */
  protected requireSetting<K extends keyof TSettings & string>(key: K): NonNullable<TSettings[K]> {
    const value = this.host.settings[key];
    if (value === undefined || value === null || value === "") {
      throw new Error(`required setting "${key}" is not configured`);
    }
    return value as NonNullable<TSettings[K]>;
  }

  /** Read a required setting as a non-empty string, throwing otherwise. Convenience for URLs/keys. */
  protected requireString(key: string): string {
    const value = this.host.settings[key];
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`required string setting "${key}" is not configured`);
    }
    return value;
  }

  /** The single HTTP path. Goes through the runtime's gated network (rate-limit + cache). */
  protected request(req: HttpRequest): Promise<HttpResponse> {
    return this.host.network.request(req);
  }

  /** GET a URL and return its decoded text body. */
  protected async fetchText(url: string, headers?: Record<string, string>): Promise<string> {
    const res = await this.request(headers ? { url, headers } : { url });
    return res.body;
  }

  /** GET a URL and parse the body as JSON. */
  protected async fetchJson<T = unknown>(
    url: string,
    headers?: Record<string, string>,
  ): Promise<T> {
    const body = await this.fetchText(url, headers);
    return JSON.parse(body) as T;
  }

  /**
   * GET a URL and return its raw bytes. The body is fetched with `responseType: "base64"` so it
   * survives transports that only carry text (the host base64-encodes; this decodes) — use it for a
   * binary resource a bridge must parse itself (a packed index, a length-prefixed blob). Binary
   * *display* assets stay URL-referenced in `Page`; don't pull image data through here.
   */
  protected async fetchBytes(url: string, headers?: Record<string, string>): Promise<Uint8Array> {
    const res = await this.request(
      headers ? { url, headers, responseType: "base64" } : { url, responseType: "base64" },
    );
    return base64ToBytes(res.body);
  }

  /** GET a URL and load its HTML into a cheerio root for CSS-selector querying. */
  protected async fetchHtml(url: string, headers?: Record<string, string>): Promise<CheerioRoot> {
    return this.parse(await this.fetchText(url, headers));
  }

  /** Parse an HTML string into a cheerio root. */
  protected parse(html: string): CheerioRoot {
    return cheerio.load(html);
  }

  /** Resolve a possibly-relative href against a base URL into an absolute URL. */
  protected resolve(base: string, href: string): string {
    return new URL(href, base).toString();
  }

  // Required read-path methods — implemented by the concrete bridge. Browse (getLists/
  // getListItems) and search (getSearchResults) are optional: a subclass declares them when its
  // capabilities include "lists"/"search", typed against the re-exported contract types.
  abstract getSeriesDetails(seriesId: string): Promise<SeriesInfo>;

  // Chapter-based read path. Concrete stubs let "direct"-only bridges extend BridgeBase without
  // overriding these; bridges that serve chapters override them as normal.
  getChapters(_seriesId: string): Promise<Chapter[]> {
    return Promise.reject(new Error("getChapters is not supported by this bridge"));
  }
  getChapterPages(_seriesId: string, _chapterId: string): Promise<Page[]> {
    return Promise.reject(new Error("getChapterPages is not supported by this bridge"));
  }

  // Batch update check: override when the backend can answer "which of these changed?" for many
  // series at once. Left undefined, the host falls back to a `getChapters` per series.
  checkForUpdates?(_seriesIds: string[]): Promise<Record<string, SeriesRevision>>;

  // Direct-read path (capability "direct"): override when the series has no chapter structure.
  getSeriesPages?(_seriesId: string): Promise<Page[]>;

  // Comments (capability "comments", with `info.comments`): override to read the source's threads.
  getComments?(_req: CommentsRequest): Promise<CommentPage>;

  // Read-sync path (capability "read-sync"): override to push progress back to the source.
  markChapterRead?(_seriesId: string, _chapterId: string): Promise<void>;
  markChapterUnread?(_seriesId: string, _chapterId: string): Promise<void>;
  setSeriesStatus?(_seriesId: string, _status: BridgeSeriesStatus): Promise<void>;
}

/**
 * Gives a bridge factory the correct type and a single obvious export. It also hands
 * `processPageImage` its bytes as this realm's `Uint8Array`: the host's own come from another
 * realm on some hosts, where they fail `instanceof Uint8Array` here and in any library they are
 * passed to.
 */
export function defineBridge(factory: BridgeFactory): BridgeFactory {
  return (host) => {
    const bridge = factory(host);
    const process = bridge.processPageImage;
    if (process) {
      bridge.processPageImage = (req) => {
        const b = req.bytes;
        return process.call(bridge, b ? { ...req, bytes: new Uint8Array(b.buffer, b.byteOffset, b.byteLength) } : req);
      };
    }
    return bridge;
  };
}
