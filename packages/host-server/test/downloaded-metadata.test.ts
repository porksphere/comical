/**
 * A downloaded series stays openable with its source out of reach, saved to the library or not. The
 * details and chapters routes fall back to the library's saved copy first (`offline-metadata.test.ts`)
 * and then to what the downloads manifest recorded: a series downloaded on a phone and then read in
 * airplane mode had its chapters on disk and no page to open them from.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { seriesGoneMessage, type BridgeInfo, type Chapter, type SeriesInfo } from "@comical/contract";
import { Downloads, InMemoryDownloadsStore } from "@comical/downloads";
import { InMemoryLibraryStore, Library } from "@comical/library";
import type { BridgeProvider } from "../src/bridge-provider.ts";
import { createRouter } from "../src/router.ts";

const INFO: BridgeInfo = {
  id: "src",
  name: "Source",
  version: "1.0.0",
  contractVersion: "2.0.0",
  languages: ["en"],
  nsfw: false,
  capabilities: [],
};

/** Series ids the source can't be reached for, and ones it says are gone. */
const down = new Set<string>();
const gone = new Set<string>();
const fail = (id: string) => {
  if (gone.has(id)) throw new Error(`threw: ${seriesGoneMessage("Taken down by the source")}`);
  if (down.has(id)) throw new Error("threw: The Internet connection appears to be offline.");
};
const bridge = {
  info: INFO,
  getSeriesDetails: async (id: string): Promise<SeriesInfo> => {
    fail(id);
    return { id, title: `Live ${id}`, description: "From the source." };
  },
  getChapters: async (id: string): Promise<Chapter[]> => {
    fail(id);
    return [
      { id: "c1", name: "Chapter 1", number: 1, group: "Scans" },
      { id: "c2", name: "Chapter 2", number: 2, group: "Scans" },
      { id: "c3", name: "Chapter 3", number: 3, group: "Scans" },
    ];
  },
};
const manager: BridgeProvider = {
  list: async () => [{ info: INFO, settings: [], configured: true, secretsSet: [], missingRequired: [], source: "registry" as const }],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get: async (id: string): Promise<any> => {
    if (id !== "src") throw new Error(`bridge not found: ${id}`);
    return bridge;
  },
  missingRequired: async () => [],
  storedSettings: async () => ({}),
  updateSettings: async () => ({}),
  invalidate: () => {},
  refresh: () => {},
};

const servers: Array<{ stop: (force: boolean) => void }> = [];
function serve(opts: Parameters<typeof createRouter>[1]) {
  const srv = Bun.serve({ port: 0, fetch: createRouter(manager, opts).fetch });
  servers.push(srv);
  const base = `http://localhost:${srv.port}`;
  return {
    get: (p: string) => fetch(`${base}${p}`),
    post: (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  };
}

const page = (index: number) => ({ index, sourceUrl: `https://example.test/${index}.jpg` });
type Api = ReturnType<typeof serve>;

/** Download chapters of a series the way a client does: enqueue each with its pages. */
async function download(api: Api, seriesId: string, chapters: Array<{ chapterId: string; chapterName?: string; number?: number; languageCode?: string; onlyPages?: number[] }>) {
  for (const { chapterId, ...meta } of chapters) {
    const res = await api.post(`/downloads/entries/src/${seriesId}/chapters/${chapterId}`, {
      title: `Kept ${seriesId}`,
      thumbnailUrl: "https://example.test/cover.jpg",
      author: "An Author",
      pages: [page(0), page(1)],
      ...meta,
    });
    expect(res.status).toBe(201);
  }
}

let library: Library;
let api: Api;

beforeAll(async () => {
  library = new Library(new InMemoryLibraryStore());
  api = serve({ library, downloads: new Downloads(new InMemoryDownloadsStore()) });
  await download(api, "kept", [
    { chapterId: "c2", chapterName: "Chapter 2", number: 2, languageCode: "en" },
    { chapterId: "c1", chapterName: "Chapter 1", number: 1, languageCode: "en" },
  ]);
});

afterAll(() => {
  for (const srv of servers) srv.stop(true);
});

describe("a downloaded series the library doesn't hold", () => {
  test("is answered by the source while the source answers", async () => {
    const detail = (await (await api.get("/bridges/src/series/kept")).json()) as { title: string; cached?: boolean };
    expect(detail).toMatchObject({ title: "Live kept", description: "From the source." });
    expect(detail.cached).toBeUndefined();
    const chapters = (await (await api.get("/bridges/src/series/kept/chapters")).json()) as Chapter[];
    expect(chapters.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
  });

  test("with the source out of reach, opens as its downloads recorded it", async () => {
    down.add("kept");
    const res = await api.get("/bridges/src/series/kept");
    expect(res.status).toBe(200);
    const detail = (await res.json()) as SeriesInfo & { cached?: boolean; cachedAt?: number };
    expect(detail).toMatchObject({ id: "kept", title: "Kept kept", thumbnailUrl: "https://example.test/cover.jpg", author: "An Author", cached: true });
    expect(detail.cachedAt).toBeGreaterThan(0);
    down.delete("kept");
  });

  test("with the source out of reach, lists the chapters downloaded, in reading order", async () => {
    down.add("kept");
    const res = await api.get("/bridges/src/series/kept/chapters");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { id: "c1", name: "Chapter 1", number: 1, languageCode: "en", pageCount: 2 },
      { id: "c2", name: "Chapter 2", number: 2, languageCode: "en", pageCount: 2 },
    ]);
    down.delete("kept");
  });

  test("a chapter downloaded without a name or a number still has something to show", async () => {
    await download(api, "bare", [{ chapterId: "extra" }, { chapterId: "c7", number: 7 }]);
    down.add("bare");
    const chapters = (await (await api.get("/bridges/src/series/bare/chapters")).json()) as Chapter[];
    expect(chapters.map((c) => [c.id, c.name])).toEqual([
      ["c7", "Chapter 7"],
      ["extra", "extra"],
    ]);
    down.delete("bare");
  });
});

describe("what is not a chapter to list", () => {
  test("a direct series' pages and a chapter kept for a few saved pages: the plain error stays", async () => {
    await download(api, "direct", [{ chapterId: "__direct__" }]);
    await download(api, "saved-pages", [{ chapterId: "c1", number: 1, onlyPages: [0] }]);
    down.add("direct").add("saved-pages");

    expect((await api.get("/bridges/src/series/direct/chapters")).ok).toBe(false);
    expect((await api.get("/bridges/src/series/saved-pages/chapters")).ok).toBe(false);
    // The series itself still opens: its pages are on disk.
    expect((await api.get("/bridges/src/series/direct")).status).toBe(200);
  });

  test("a series with nothing downloaded keeps its error", async () => {
    down.add("never");
    expect((await api.get("/bridges/src/series/never")).ok).toBe(false);
    expect((await api.get("/bridges/src/series/never/chapters")).ok).toBe(false);
  });
});

describe("the source's word that a series is gone", () => {
  test("is not papered over by the downloads", async () => {
    gone.add("kept");
    const res = await api.get("/bridges/src/series/kept");
    expect(res.status).toBe(410);
    expect(((await res.json()) as { gone: { reason: string } }).gone).toEqual({ reason: "Taken down by the source" });
    expect((await api.get("/bridges/src/series/kept/chapters")).status).toBe(410);
    gone.delete("kept");
  });
});

describe("a downloaded series the library holds too", () => {
  test("the library's saved copy goes first: it is the fuller one", async () => {
    await download(api, "both", [{ chapterId: "c1", chapterName: "Chapter 1", number: 1 }]);
    await library.collectSeries({ bridgeId: "src", seriesId: "both" }, { seriesTitle: "Both" });
    await library.cacheSeriesDetail("src:both", { id: "both", title: "Both", description: "Saved with the library." });
    await library.syncChapters("src:both", [
      { id: "c1", name: "Chapter 1", number: 1, group: "Scans" },
      { id: "c2", name: "Chapter 2", number: 2, group: "Scans" },
    ]);
    down.add("both");

    const detail = (await (await api.get("/bridges/src/series/both")).json()) as SeriesInfo & { cached?: boolean };
    expect(detail).toMatchObject({ description: "Saved with the library.", cached: true });
    const chapters = (await (await api.get("/bridges/src/series/both/chapters")).json()) as Chapter[];
    expect(chapters.map((c) => c.id)).toEqual(["c1", "c2"]);
  });

  test("a library entry with nothing saved yet falls through to the downloads", async () => {
    await download(api, "unsynced", [{ chapterId: "c1", chapterName: "Chapter 1", number: 1 }]);
    // Collected with the source already out of reach: the library has no detail or list to capture.
    down.add("unsynced");
    await library.collectSeries({ bridgeId: "src", seriesId: "unsynced" }, { seriesTitle: "Unsynced" });
    expect(await library.getCachedDetail("src:unsynced")).toBeUndefined();

    const detail = (await (await api.get("/bridges/src/series/unsynced")).json()) as SeriesInfo & { cached?: boolean };
    expect(detail).toMatchObject({ title: "Kept unsynced", cached: true });
    const chapters = (await (await api.get("/bridges/src/series/unsynced/chapters")).json()) as Chapter[];
    expect(chapters.map((c) => c.id)).toEqual(["c1"]);
  });
});

describe("hosts without one of the two", () => {
  test("downloads without a library: the same fallback", async () => {
    const only = serve({ downloads: new Downloads(new InMemoryDownloadsStore()) });
    await download(only, "solo", [{ chapterId: "c1", chapterName: "Chapter 1", number: 1 }]);
    down.add("solo");

    expect(await (await only.get("/bridges/src/series/solo")).json()).toMatchObject({ title: "Kept solo", cached: true });
    expect(((await (await only.get("/bridges/src/series/solo/chapters")).json()) as Chapter[]).map((c) => c.id)).toEqual(["c1"]);
  });

  test("no downloads module: the error is the source's, as before", async () => {
    const none = serve({ library });
    down.add("kept");
    expect((await none.get("/bridges/src/series/kept")).ok).toBe(false);
    expect((await none.get("/bridges/src/series/kept/chapters")).ok).toBe(false);
    down.delete("kept");
  });

  test("a bridge that is no longer installed: its downloads still open", async () => {
    const dl = new Downloads(new InMemoryDownloadsStore());
    const host = serve({ downloads: dl });
    await dl.enqueueChapter({ bridgeId: "removed", seriesId: "s", title: "Orphan" }, { chapterId: "c1", chapterName: "Chapter 1", number: 1 }, [page(0)]);

    expect(await (await host.get("/bridges/removed/series/s")).json()).toMatchObject({ title: "Orphan", cached: true });
    expect(((await (await host.get("/bridges/removed/series/s/chapters")).json()) as Chapter[]).map((c) => c.id)).toEqual(["c1"]);
    expect((await host.get("/bridges/removed/series/other")).status).toBe(404);
  });
});
