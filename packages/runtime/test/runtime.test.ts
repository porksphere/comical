/** ComicalRuntime — auto-tracker-linking, title-search suggestions, and read-sync. */
import { describe, expect, test } from "bun:test";
import type { Bridge, BridgeInfo, Chapter, PagedRequest, SeriesEntry, SeriesInfo, Tracker, TrackerEntryUpdate, TrackerInfo, TrackerLibraryEntry } from "@comical/contract";
import { MAX_UPDATE_CHECK_BATCH, seriesGoneMessage, trackerEntryUpdateSchema } from "@comical/contract";
import { entryKey, InMemoryLibraryStore, Library, type TrackerLink } from "@comical/library";
import { ComicalRuntime, type BridgeProvider, type TrackerImportItem, type TrackerProvider } from "@comical/runtime";

// ── Helpers ────────────────────────────────────────────────────────────────────

function makeLib() {
  return new Library(new InMemoryLibraryStore());
}

const BRIDGE_INFO: BridgeInfo = {
  id: "test",
  name: "Test",
  version: "0.0.0",
  contractVersion: "2.0.0",
  languages: ["en"],
  nsfw: false,
  capabilities: [],
};

const TRACKER_INFO: TrackerInfo = {
  id: "anilist",
  name: "AniList",
  version: "0.0.0",
  contractVersion: "2.0.0",
  capabilities: ["search", "status-sync"],
};

/** A minimal bridge that returns controlled series info. */
function mockBridge(info: Partial<SeriesInfo> & { id: string; title: string }): Bridge {
  return {
    info: BRIDGE_INFO,
    async getSeriesDetails() { return info; },
  };
}

/**
 * A bridge that also exposes chapters and read-state, for backgroundSync / tracker-pull tests.
 * `chapters` are returned by getChapters; `readChapters` (ids) by getReadChapters (read-sync cap).
 */
function syncBridge(opts: {
  details: Partial<SeriesInfo> & { id: string; title: string };
  chapters?: Chapter[];
  readChapters?: string[];
}): Bridge {
  return {
    info: { ...BRIDGE_INFO, capabilities: opts.readChapters ? ["read-sync"] : [] },
    async getSeriesDetails() { return opts.details; },
    async getChapters() { return opts.chapters ?? []; },
    ...(opts.readChapters && { async getReadChapters() { return opts.readChapters!; } }),
  };
}

function mockBridgeProvider(bridge: Bridge): BridgeProvider {
  return { get: async () => bridge };
}

/**
 * One captured `updateEntry` call — the WHOLE payload, not just `chaptersRead`. Status, dates and
 * progress now travel together in a single push, and asserting on the merged object is what proves
 * a status-only push carries no progress (and vice versa).
 */
type PushCall = { externalId: string | number } & TrackerEntryUpdate;

/** Today as `YYYY-MM-DD`, matching the runtime's own local-time stamp. */
const TODAY = new Date().toLocaleDateString("sv-SE");

/** A minimal tracker with controllable search results, push capture, and a pullable library list. */
function mockTracker(
  id: string,
  opts: {
    capabilities?: TrackerInfo["capabilities"];
    searchResults?: Array<{ externalId: number; title: string }>;
    updateCalls?: PushCall[];
    libraryEntries?: TrackerLibraryEntry[];
  } = {},
): Tracker {
  return {
    info: { ...TRACKER_INFO, id, capabilities: opts.capabilities ?? TRACKER_INFO.capabilities },
    async search(query) {
      void query;
      return { items: (opts.searchResults ?? []).map((r) => ({ externalId: r.externalId, title: r.title })) };
    },
    async updateEntry(externalId, update) {
      opts.updateCalls?.push({ externalId, ...update });
    },
    async getLibrary() {
      return { items: opts.libraryEntries ?? [] };
    },
  };
}

const ch = (id: string, number: number): Chapter => ({ id, name: `Ch ${number}`, number });

// Cursors are opaque to the runtime, so these fakes use the simplest possible encoding — the page
// number as a decimal string. That is exactly the freedom the contract gives a bridge: the runtime
// only stores and echoes what it gets back, and stops when there is no `nextCursor`.
const cursorPage = (req?: PagedRequest): number => (req?.cursor ? Number(req.cursor) : 1);
const pageCursor = (page: number, hasMore: boolean): string | undefined =>
  hasMore ? String(page) : undefined;

function mockTrackerProvider(trackers: Tracker[]): TrackerProvider {
  const map = new Map(trackers.map((t) => [t.info.id, t]));
  return {
    get: async (id) => {
      const t = map.get(id);
      if (!t) throw new Error(`tracker not found: ${id}`);
      return t;
    },
    list: async () => trackers.map((t) => ({ info: { id: t.info.id, capabilities: t.info.capabilities } })),
  };
}

// ── Offline metadata capture ─────────────────────────────────────────────────

describe("collectSeries — offline metadata capture", () => {
  test("caches the full series detail and seeds the chapter list at add time", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "One Piece", description: "Pirates.", author: "Oda" },
      chapters: [ch("c1", 1), ch("c2", 2)],
    });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });

    await runtime.collectSeries("test", "s1");

    const detail = await lib.getCachedDetail("test:s1");
    expect(detail?.info.description).toBe("Pirates.");
    const chapters = await lib.getCachedChapters("test:s1");
    expect(chapters?.chapters.map((c) => c.id)).toEqual(["c1", "c2"]);
  });

  test("captures the detail even when the caller supplied a full snapshot (no earlier fetch)", async () => {
    const lib = makeLib();
    const bridge = syncBridge({ details: { id: "s1", title: "One Piece", description: "Pirates." } });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });

    await runtime.collectSeries("test", "s1", { seriesTitle: "One Piece" });

    expect((await lib.getCachedDetail("test:s1"))?.info.description).toBe("Pirates.");
  });

  test("a failing capture never fails the add", async () => {
    const lib = makeLib();
    const bridge: Bridge = {
      info: BRIDGE_INFO,
      async getSeriesDetails() { throw new Error("source down"); },
    };
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });

    await runtime.collectSeries("test", "s1", { seriesTitle: "Known Title" });

    expect(await lib.isCollected("test:s1")).toBe(true);
    expect(await lib.getCachedDetail("test:s1")).toBeUndefined();
  });
});

// ── Auto-link via externalIds ─────────────────────────────────────────────────

describe("collectSeries — auto-link via externalIds", () => {
  test("links tracker when bridge externalId matches loaded tracker id", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "One Piece", externalIds: { anilist: 123 } });
    const tracker = mockTracker("anilist");
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");

    const links = await lib.listTrackerLinks("test:s1");
    expect(links).toHaveLength(1);
    expect(links[0]?.trackerId).toBe("anilist");
    expect(links[0]?.externalId).toBe(123);
  });

  test("does not duplicate link on re-add", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "One Piece", externalIds: { anilist: 123 } });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([mockTracker("anilist")]),
    });

    await runtime.collectSeries("test", "s1");
    await runtime.collectSeries("test", "s1");

    expect(await lib.listTrackerLinks("test:s1")).toHaveLength(1);
  });

  test("auto-links only the matching tracker, leaves others for suggestions", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "One Piece", externalIds: { anilist: 123 } });
    const malTracker = mockTracker("mal", { searchResults: [{ externalId: 456, title: "One Piece" }] });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([mockTracker("anilist"), malTracker]),
    });

    const result = await runtime.collectSeries("test", "s1");

    // anilist was auto-linked; mal goes through search → suggestion
    const links = await lib.listTrackerLinks("test:s1");
    expect(links.map((l) => l.trackerId)).toEqual(["anilist"]);
    expect(result.trackerSuggestions).toHaveLength(1);
    expect(result.trackerSuggestions![0]!.trackerId).toBe("mal");
    expect(result.trackerSuggestions![0]!.result.externalId).toBe(456);
  });
});

// ── Title-search suggestions ─────────────────────────────────────────────────

describe("collectSeries — title-search suggestions", () => {
  test("returns tracker suggestions when no externalIds are available", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Berserk" }); // no externalIds
    const tracker = mockTracker("anilist", { searchResults: [{ externalId: 789, title: "Berserk" }] });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    const result = await runtime.collectSeries("test", "s1");

    expect(result.trackerSuggestions).toHaveLength(1);
    expect(result.trackerSuggestions![0]!.trackerId).toBe("anilist");
    expect(result.trackerSuggestions![0]!.result.externalId).toBe(789);
    // Should NOT have auto-linked
    expect(await lib.listTrackerLinks("test:s1")).toHaveLength(0);
  });

  test("returns no suggestions when tracker search returns empty", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Obscure Title" });
    const tracker = mockTracker("anilist", { searchResults: [] });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    const result = await runtime.collectSeries("test", "s1");

    expect(result.trackerSuggestions).toBeUndefined();
  });

  test("returns no suggestions when no trackers configured", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series" });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });

    const result = await runtime.collectSeries("test", "s1");

    expect(result.trackerSuggestions).toBeUndefined();
  });
});

// ── syncEntryToTrackers ───────────────────────────────────────────────────────

describe("syncEntryToTrackers", () => {
  test("pushes chaptersRead to linked tracker after markRead", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series", externalIds: { anilist: 111 } });
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", { updateCalls });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    await lib.syncChapters("test:s1", [{ id: "c1", name: "Ch 1", number: 1 }]);
    await runtime.markRead("test", "s1", "c1", true, "Ch 1");

    expect(updateCalls.length).toBeGreaterThan(0);
    expect(updateCalls[0]!.externalId).toBe(111);
  });

  test("does nothing when no tracker links exist", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series" }); // no externalIds, no search match
    const updateCalls: Array<{ externalId: string | number }> = [];
    const tracker = mockTracker("anilist", { searchResults: [], updateCalls: [] });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    await lib.syncChapters("test:s1", [{ id: "c1", name: "Ch 1", number: 1 }]);
    await runtime.markRead("test", "s1", "c1", true, "Ch 1");

    expect(updateCalls).toHaveLength(0);
  });

  test("pushes the highest read chapter NUMBER, not a count", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series", externalIds: { anilist: 111 } });
    const updateCalls: PushCall[] = [];
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([mockTracker("anilist", { updateCalls })]),
    });

    await runtime.collectSeries("test", "s1");
    // Three chapters read, but the highest number is 2.5 — a count (3) would be wrong.
    await runtime.markReadUpTo("test", "s1", [ch("c1", 1), ch("c2", 2), ch("c2_5", 2.5)], "c2_5");

    expect(updateCalls.at(-1)!.chaptersRead).toBe(2.5);
  });

  test("does not re-push a count the tracker is already known to hold", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series", externalIds: { anilist: 111 } });
    const updateCalls: PushCall[] = [];
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([mockTracker("anilist", { updateCalls })]),
    });

    await runtime.collectSeries("test", "s1");
    await runtime.markRead("test", "s1", "c2", true, "Ch 2", 2);
    await runtime.markRead("test", "s1", "c1", true, "Ch 1", 1); // re-reading an earlier chapter
    await runtime.markRead("test", "s1", "c2", true, "Ch 2", 2); // and re-marking the same one

    // Only the first read moved the high-water mark, so only it reached the tracker — the other two
    // would have been identical writes burning a rate-limited slot on every page turn. That first
    // push also carries "reading": a link with no known status has never been seen on the service,
    // so the read that creates it is the start of reading.
    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 2, status: "reading", startedAt: TODAY }]);
  });

  test("a failing push is reported to the log instead of being swallowed, and never fails the read", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series", externalIds: { anilist: 111 } });
    const warns: unknown[][] = [];
    const tracker: Tracker = {
      ...mockTracker("anilist"),
      async updateEntry() { throw new Error("AniList: invalid or expired access token"); },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
      log: { debug() {}, info() {}, warn: (...args) => { warns.push(args); }, error() {} },
    });

    await runtime.collectSeries("test", "s1");
    await lib.syncChapters("test:s1", [{ id: "c1", name: "Ch 1", number: 1 }]);

    // The read itself still succeeds…
    await runtime.markRead("test", "s1", "c1", true, "Ch 1");
    const read = (await lib.getProgress("test:s1")).filter((p) => p.read).map((p) => p.chapterId);
    expect(read).toEqual(["c1"]);

    // …but the dropped push is now visible.
    expect(warns).toHaveLength(1);
    expect(String(warns[0]![0])).toContain("tracker push failed: anilist test:s1");
    expect(String(warns[0]![1])).toContain("invalid or expired access token");
  });

  test("retries a transient push failure and succeeds without reporting anything", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series", externalIds: { anilist: 111 } });
    const warns: unknown[][] = [];
    let attempts = 0;
    const tracker: Tracker = {
      ...mockTracker("anilist"),
      async updateEntry() {
        attempts++;
        if (attempts < 3) throw new Error("network request failed");
      },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
      log: { debug() {}, info() {}, warn: (...args) => { warns.push(args); }, error() {} },
    });

    await runtime.collectSeries("test", "s1");
    await lib.syncChapters("test:s1", [{ id: "c1", name: "Ch 1", number: 1 }]);
    await runtime.markRead("test", "s1", "c1", true, "Ch 1");

    expect(attempts).toBe(3);
    expect(warns).toHaveLength(0);
    const [link] = await lib.listTrackerLinks("test:s1");
    expect(link).toMatchObject({ chaptersRead: 1 });
  });

  test("gives up immediately on an auth failure — retrying a dead token just burns rate limit", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series", externalIds: { anilist: 111 } });
    let attempts = 0;
    const tracker: Tracker = {
      ...mockTracker("anilist"),
      async updateEntry() {
        attempts++;
        throw new Error("AniList: invalid or expired access token");
      },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    await lib.syncChapters("test:s1", [{ id: "c1", name: "Ch 1", number: 1 }]);
    await runtime.markRead("test", "s1", "c1", true, "Ch 1");

    expect(attempts).toBe(1);
  });

  test("a push failure leaves the link's lastSyncAt unstamped (not a false 'synced just now')", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series", externalIds: { anilist: 111 } });
    const tracker: Tracker = {
      ...mockTracker("anilist"),
      async updateEntry() { throw new Error("network down"); },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    }); // no log configured — must still not throw

    await runtime.collectSeries("test", "s1");
    await lib.syncChapters("test:s1", [{ id: "c1", name: "Ch 1", number: 1 }]);
    await runtime.markRead("test", "s1", "c1", true, "Ch 1");

    const [link] = await lib.listTrackerLinks("test:s1");
    expect(link!.lastSyncAt).toBeUndefined();
  });
});

// ── Status sync: completion, reading/rereading, dates, clamping ───────────────

describe("syncEntryToTrackers — status", () => {
  /**
   * A linked, chapter-synced entry ready for status assertions. `status` is the bridge's publication
   * status (trigger B's input, cached at add time); `link` patches the tracker link the way a pull
   * would have — the only way `totalChapters` or a service-side status ever gets there.
   */
  async function setup(opts: {
    chapters: Chapter[];
    status?: SeriesInfo["status"];
    link?: Partial<TrackerLink>;
    read?: Chapter[];
  }) {
    const lib = makeLib();
    const updateCalls: PushCall[] = [];
    const bridge = syncBridge({
      details: {
        id: "s1",
        title: "Series",
        externalIds: { anilist: 111 },
        ...(opts.status && { status: opts.status }),
      },
      chapters: opts.chapters,
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([mockTracker("anilist", { updateCalls })]),
    });
    await runtime.collectSeries("test", "s1"); // auto-links anilist:111, caches the detail + chapters
    if (opts.link) await lib.updateTrackerLink("test:s1", "anilist", opts.link);
    // Seeded through the library, not the runtime, so the pushes under test are the only ones.
    for (const c of opts.read ?? []) await lib.markRead("test:s1", c.id, true, c.name, c.number);
    return { lib, runtime, updateCalls };
  }

  const CH = [ch("c1", 1), ch("c2", 2), ch("c3", 3)];

  test("trigger B: a fully-read COMPLETED series completes even when progress didn't move", async () => {
    // The reported bug. The watermark already holds 3, so there is no progress to report — and the
    // old push was progress-only, which is exactly why the tracker sat on "Reading" forever.
    const { lib, runtime, updateCalls } = await setup({
      chapters: CH,
      status: "completed",
      link: { chaptersRead: 3 },
      read: CH,
    });

    await runtime.markRead("test", "s1", "c3", true, "Ch 3", 3);

    expect(updateCalls).toEqual([{ externalId: 111, status: "completed", finishedAt: TODAY }]);
    const link = await lib.getTrackerLink("test:s1", "anilist");
    expect(link).toMatchObject({ status: "completed", chaptersRead: 3 });
    expect(link!.completedPushedAt).toBeGreaterThan(0);
  });

  test("a status-only push never drags the watermark down to local progress", async () => {
    // A pull had raised the watermark to 70 (the tracker holds more than this source publishes).
    // Writing `chaptersRead` unconditionally would reset it to 3 and re-push forever.
    const { lib, runtime, updateCalls } = await setup({
      chapters: CH,
      status: "completed",
      link: { chaptersRead: 70 },
      read: CH,
    });

    await runtime.markRead("test", "s1", "c3", true, "Ch 3", 3);

    expect(updateCalls[0]).not.toHaveProperty("chaptersRead");
    expect((await lib.getTrackerLink("test:s1", "anilist"))!.chaptersRead).toBe(70);
  });

  test("trigger A: reaching the tracker's own total completes a series the bridge calls unknown", async () => {
    // No usable publication status, so trigger B can never fire: completion then rests on the tracker's total alone.
    const { runtime, updateCalls } = await setup({
      chapters: [ch("c20", 20)],
      link: { totalChapters: 20, status: "reading" },
    });

    await runtime.markRead("test", "s1", "c20", true, "Ch 20", 20);

    expect(updateCalls).toEqual([
      { externalId: 111, chaptersRead: 20, status: "completed", finishedAt: TODAY },
    ]);
  });

  test("progress is clamped to the tracker's total, and the clamped value settles", async () => {
    const { lib, runtime, updateCalls } = await setup({
      chapters: [ch("c70", 70)],
      link: { totalChapters: 66, status: "reading" },
    });

    await runtime.markRead("test", "s1", "c70", true, "Ch 70", 70);
    expect(updateCalls.at(-1)).toMatchObject({ chaptersRead: 66 });
    expect((await lib.getTrackerLink("test:s1", "anilist"))!.chaptersRead).toBe(66);

    // Comparing the CLAMPED value against the watermark is what stops this repeating: local (70) is
    // permanently "ahead" of a total of 66, so an unclamped comparison would re-push on every read.
    await runtime.syncEntryToTrackers("test", "s1");
    expect(updateCalls).toHaveLength(1);
  });

  test("completion is pushed exactly once", async () => {
    const { runtime, updateCalls } = await setup({
      chapters: CH,
      status: "completed",
      link: { chaptersRead: 3 },
      read: CH,
    });

    await runtime.syncEntryToTrackers("test", "s1");
    await runtime.syncEntryToTrackers("test", "s1");
    await runtime.syncEntryToTrackers("test", "s1");

    expect(updateCalls).toHaveLength(1);
  });

  test("a status the user set themselves is never overwritten with 'completed'", async () => {
    // Someone deliberately dropped a series they'd finished reading. Inferring "already pushed" from
    // `link.status` would fail here, because a pull overwrites that field with the service's truth —
    // so the sentinel is `completedPushedAt`, which records only what WE sent.
    const { lib, runtime, updateCalls } = await setup({
      chapters: CH,
      status: "completed",
      link: { chaptersRead: 3, completedPushedAt: 1_000 },
      read: CH,
    });

    await runtime.syncEntryToTrackers("test", "s1");
    // …and still nothing after a pull rewrites the link's status to the user's own choice.
    await lib.updateTrackerLink("test:s1", "anilist", { status: "dropped" });
    await runtime.syncEntryToTrackers("test", "s1");

    expect(updateCalls).toEqual([]);
  });

  test("a fully-read ONGOING series moves progress and stays 'reading'", async () => {
    const { runtime, updateCalls } = await setup({
      chapters: CH,
      status: "ongoing",
      link: { status: "reading" },
      read: [CH[0]!, CH[1]!],
    });

    await runtime.markRead("test", "s1", "c3", true, "Ch 3", 3);

    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 3 }]);
  });

  test("a PLANNING link flips to reading, with a start date", async () => {
    const { runtime, updateCalls } = await setup({ chapters: CH, link: { status: "planning" } });

    await runtime.markRead("test", "s1", "c1", true, "Ch 1", 1);

    expect(updateCalls).toEqual([
      { externalId: 111, chaptersRead: 1, status: "reading", startedAt: TODAY },
    ]);
  });

  test("an ON_HOLD link keeps its status — resuming a paused series is the user's call", async () => {
    const { runtime, updateCalls } = await setup({ chapters: CH, link: { status: "on_hold" } });

    await runtime.markRead("test", "s1", "c1", true, "Ch 1", 1);

    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 1 }]);
  });

  test("reading a series the tracker already holds as completed is a re-read", async () => {
    const { runtime, updateCalls } = await setup({
      chapters: CH,
      link: { status: "completed", chaptersRead: 3, completedPushedAt: 1_000 },
    });

    await runtime.markRead("test", "s1", "c1", true, "Ch 1", 1);
    // Nothing yet: progress (1) is below the watermark (3), so there's no new information.
    expect(updateCalls).toEqual([]);

    await runtime.markRead("test", "s1", "c4", true, "Ch 4", 4);
    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 4, status: "rereading" }]);
  });

  test("an in-progress re-read is left alone", async () => {
    const { runtime, updateCalls } = await setup({
      chapters: CH,
      link: { status: "rereading", chaptersRead: 1 },
    });

    await runtime.markRead("test", "s1", "c2", true, "Ch 2", 2);

    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 2 }]);
  });

  test("every pushed payload is a valid TrackerEntryUpdate", async () => {
    const { runtime, updateCalls } = await setup({
      chapters: CH,
      status: "completed",
      link: { status: "planning" },
      read: [CH[0]!, CH[1]!],
    });

    await runtime.markRead("test", "s1", "c3", true, "Ch 3", 3);

    expect(updateCalls).toHaveLength(1);
    for (const { externalId, ...update } of updateCalls) {
      void externalId;
      expect(() => trackerEntryUpdateSchema.parse(update)).not.toThrow();
    }
    // Completion wins over the planning→reading transition: one status, and it's the finished one.
    expect(updateCalls[0]).toMatchObject({ status: "completed", finishedAt: TODAY });
    expect(updateCalls[0]).not.toHaveProperty("startedAt");
  });

  test("a failed completion push leaves completedPushedAt unset so the next sync retries", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 }, status: "completed" },
      chapters: CH,
    });
    let fail = true;
    const calls: PushCall[] = [];
    const base = mockTracker("anilist", { updateCalls: calls });
    const tracker: Tracker = {
      ...base,
      async updateEntry(externalId, update) {
        if (fail) throw new Error("AniList: invalid or expired access token");
        return base.updateEntry!(externalId, update);
      },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    await lib.updateTrackerLink("test:s1", "anilist", { chaptersRead: 3 });
    for (const c of CH) await lib.markRead("test:s1", c.id, true, c.name, c.number);

    await runtime.syncEntryToTrackers("test", "s1");
    expect((await lib.getTrackerLink("test:s1", "anilist"))!.completedPushedAt).toBeUndefined();

    fail = false;
    await runtime.syncEntryToTrackers("test", "s1");
    expect(calls).toEqual([{ externalId: 111, status: "completed", finishedAt: TODAY }]);
    expect((await lib.getTrackerLink("test:s1", "anilist"))!.completedPushedAt).toBeGreaterThan(0);
  });

  test("a sync mirrors the tracker's own chapter count onto the link", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: CH,
    });
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      libraryEntries: [
        { externalId: 111, title: "Series", status: "reading", chaptersRead: 2, totalChapters: 66 },
      ],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({
      status: "reading",
      chaptersRead: 2,
      totalChapters: 66,
    });
  });
});

// ── markActivityRead ─────────────────────────────────────────────────────────

describe("markActivityRead", () => {
  /** A library + runtime whose entry has two detected activity chapters, one already read. */
  async function withFeed(tracker: Tracker, lib = makeLib()) {
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c1", 1)],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });
    await runtime.collectSeries("test", "s1"); // baseline sync — no activity yet
    await lib.syncChapters("test:s1", [ch("c1", 1), ch("c2", 2), ch("c3", 3)]);
    return { lib, runtime };
  }

  test("clearing a series' feed pushes the new progress to its tracker", async () => {
    // Previously the one way to mark chapters read that never reached a tracker: the route called
    // the library directly, bypassing the runtime.
    const updateCalls: PushCall[] = [];
    const { lib, runtime } = await withFeed(mockTracker("anilist", { updateCalls }));

    const { marked } = await runtime.markActivityRead("test", "s1");

    expect(marked).toBe(2);
    expect(updateCalls).toEqual([
      { externalId: 111, chaptersRead: 3, status: "reading", startedAt: TODAY },
    ]);
    const read = new Set((await lib.getProgress("test:s1")).filter((p) => p.read).map((p) => p.chapterId));
    expect(read).toEqual(new Set(["c2", "c3"]));
  });

  test("a tracker failure never fails the mark", async () => {
    const tracker: Tracker = {
      ...mockTracker("anilist"),
      async updateEntry() { throw new Error("AniList: invalid or expired access token"); },
    };
    const { runtime } = await withFeed(tracker);

    expect(await runtime.markActivityRead("test", "s1")).toEqual({ marked: 2 });
  });
});

// ── backgroundSync — never reads from a tracker ──────────────────────────────

describe("backgroundSync — trackers are push-only", () => {
  test("a tracker that is ahead is never consulted: no chapter is marked, no list is fetched", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c1", 1), ch("c2", 2), ch("c3", 3)],
    });
    let libraryFetches = 0;
    const base = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 3 }],
    });
    const tracker: Tracker = {
      ...base,
      async getLibrary(req) { libraryFetches++; return base.getLibrary!(req); },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111
    await runtime.markRead("test", "s1", "c1", true, "Ch 1", 1);

    const res = await runtime.backgroundSync({ force: true });

    const read = new Set((await lib.getProgress("test:s1")).filter((p) => p.read).map((p) => p.chapterId));
    expect(read).toEqual(new Set(["c1"]));
    expect(res.readSynced).toBe(0);
    expect(libraryFetches).toBe(0);
    // The watermark is what the read pushed (1), not the tracker's 3 — that number was never seen.
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ chaptersRead: 1 });
  });
});

// ── syncEntryWithTracker — scoped, manual per-entry PUSH-ONLY sync ───────────

describe("syncEntryWithTracker", () => {
  test("tracker ahead: records what it holds on the link, marks NOTHING read, pushes nothing", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c1", 1), ch("c2", 2), ch("c3", 3)],
    });
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      updateCalls,
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 2, totalChapters: 3 }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(res).toEqual({ updated: true, pushed: false, chaptersRead: 2, trackerRead: 2 });
    expect(updateCalls).toEqual([]);
    const [link] = await lib.listTrackerLinks("test:s1");
    expect(link).toMatchObject({ trackerId: "anilist", status: "reading", chaptersRead: 2, totalChapters: 3 });
    // Read state is the library's: the tracker's count is shown on the link, never applied.
    const read = (await lib.getProgress("test:s1")).filter((p) => p.read);
    expect(read).toEqual([]);
    expect(await lib.getResume("test:s1")).toBeUndefined();
  });

  test("tracker ahead, local partly read: local progress stays where it is", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c1", 1), ch("c2", 2), ch("c3", 3)],
    });
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      updateCalls,
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 3 }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    await lib.markRead("test:s1", "c1", true, "Ch 1", 1);

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(res).toEqual({ updated: true, pushed: false, chaptersRead: 3, trackerRead: 3 });
    expect(updateCalls).toEqual([]);
    const read = new Set((await lib.getProgress("test:s1")).filter((p) => p.read).map((p) => p.chapterId));
    expect(read).toEqual(new Set(["c1"]));
    // Resume goes by the local read marks — c1 is done, so c2 — not by the tracker's 3.
    expect(await lib.getResume("test:s1")).toEqual({ chapterId: "c2", lastPage: 0 });
    // The watermark rose to the tracker's number, so reading c2 next pushes nothing: the tracker
    // already leads. Only passing it does.
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ chaptersRead: 3 });
  });

  test("pushes when local is ahead: writes the local count to the tracker, marks nothing new read", async () => {
    const lib = makeLib();
    const chapters = [ch("c1", 1), ch("c2", 2), ch("c3", 3)];
    const bridge = syncBridge({ details: { id: "s1", title: "Series", externalIds: { anilist: 111 } }, chapters });
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      updateCalls,
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 1 }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111
    // Read locally without going through the runtime, so the only push is the one under test.
    await lib.markRead("test:s1", "c3", true, "Ch 3", 3);

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(res).toEqual({ updated: true, pushed: true, chaptersRead: 3, trackerRead: 1 });
    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 3 }]);
    const [link] = await lib.listTrackerLinks("test:s1");
    expect(link).toMatchObject({ chaptersRead: 3 });
    expect(link!.lastSyncAt).toBeGreaterThan(0);
  });

  test("pushes (creating the entry) when the tracker's list has nothing for the link", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c1", 1), ch("c2", 2)],
    });
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      updateCalls,
      libraryEntries: [],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111
    await lib.markRead("test:s1", "c2", true, "Ch 2", 2);

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(res).toEqual({ updated: true, pushed: true, chaptersRead: 2, trackerRead: 0 });
    // The tracker has no entry at all, so this push creates one — hence "reading" and a start date.
    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 2, status: "reading", startedAt: TODAY }]);
  });

  test("neither side moves when both are level: no push", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c1", 1), ch("c2", 2)],
    });
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      updateCalls,
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 2 }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111
    await lib.markRead("test:s1", "c1", true, "Ch 1", 1);
    await lib.markRead("test:s1", "c2", true, "Ch 2", 2);

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(res).toEqual({ updated: true, pushed: false, chaptersRead: 2, trackerRead: 2 });
    expect(updateCalls).toEqual([]);
  });

  test("a push-only tracker (status-sync, no library-sync) still pushes without pulling a list", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c1", 1), ch("c2", 2)],
    });
    const updateCalls: PushCall[] = [];
    let libraryCalls = 0;
    const base = mockTracker("anilist", { capabilities: ["status-sync"], updateCalls });
    const tracker: Tracker = {
      ...base,
      async getLibrary(req) { libraryCalls++; return base.getLibrary!(req); },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111
    await lib.markRead("test:s1", "c2", true, "Ch 2", 2);

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(res).toEqual({ updated: true, pushed: true, chaptersRead: 2, trackerRead: 0 });
    // No lookup means no known status either, so this is still the "first read" transition.
    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 2, status: "reading", startedAt: TODAY }]);
    expect(libraryCalls).toBe(0);
  });

  test("a list-only tracker (library-sync, no status-sync) never pushes, even when local is ahead", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c1", 1), ch("c2", 2), ch("c3", 3)],
    });
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync"],
      updateCalls,
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 1 }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111
    await lib.markRead("test:s1", "c3", true, "Ch 3", 3);

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    // The tracker's 1 is recorded on the link; nothing is pushed and nothing is marked — c1 stays
    // unread, since read state only ever comes from the reader here.
    expect(res).toEqual({ updated: true, pushed: false, chaptersRead: 1, trackerRead: 1 });
    expect(updateCalls).toEqual([]);
    const read = new Set((await lib.getProgress("test:s1")).filter((p) => p.read).map((p) => p.chapterId));
    expect(read).toEqual(new Set(["c3"]));
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ status: "reading", chaptersRead: 1 });
  });

  test("throws when the entry has no link for that tracker", async () => {
    const lib = makeLib();
    const bridge = mockBridge({ id: "s1", title: "Series" });
    const tracker = mockTracker("anilist", { capabilities: ["library-sync"] });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // no externalIds on this series → no auto-link

    await expect(runtime.syncEntryWithTracker("test", "s1", "anilist")).rejects.toThrow(/no anilist link/);
  });

  test("throws when the tracker can neither look up nor push", async () => {
    const lib = makeLib();
    const bridge = syncBridge({ details: { id: "s1", title: "Series", externalIds: { anilist: 111 } } });
    const tracker = mockTracker("anilist", { capabilities: ["search"] });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111

    await expect(runtime.syncEntryWithTracker("test", "s1", "anilist")).rejects.toThrow(
      /neither library-sync nor status-sync/,
    );
  });

  test("returns updated: false when neither side has anything to move", async () => {
    const lib = makeLib();
    const bridge = syncBridge({ details: { id: "s1", title: "Series", externalIds: { anilist: 111 } } });
    const tracker = mockTracker("anilist", { capabilities: ["library-sync"], libraryEntries: [] });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(res).toEqual({ updated: false, pushed: false, chaptersRead: 0, trackerRead: 0 });
  });

  test("paginates through getLibrary until the linked entry is found", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c1", 1)],
    });
    const pages: Record<number, TrackerLibraryEntry[]> = {
      1: [{ externalId: 222, title: "Other", status: "reading" }],
      2: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 1 }],
    };
    const calledPages: number[] = [];
    const tracker: Tracker = {
      info: { ...TRACKER_INFO, id: "anilist", capabilities: ["library-sync"] },
      async getLibrary(req) {
        const page = cursorPage(req);
        calledPages.push(page);
        return { items: pages[page]!, nextCursor: pageCursor(page + 1, page + 1 in pages) };
      },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(res).toEqual({ updated: true, pushed: false, chaptersRead: 1, trackerRead: 1 });
    expect(calledPages).toEqual([1, 2]);
  });

  // The reason "local ahead" is measured against the link's watermark and not against what the
  // tracker reports back. AniList's `progress` and MAL's `num_chapters_read` are integers, so a
  // decimal chapter comes back truncated — forever lower than local, if you compare against it.
  test("an integer-only tracker's truncated echo does not cause a repeat push", async () => {
    const lib = makeLib();
    const chapters = [ch("c12", 12), ch("c12.5", 12.5)];
    const bridge = syncBridge({ details: { id: "s1", title: "Series", externalIds: { anilist: 111 } }, chapters });
    const updateCalls: PushCall[] = [];
    // Stores whatever it's given as an integer and reports that back, exactly like AniList.
    const entries: TrackerLibraryEntry[] = [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 0 }];
    const tracker: Tracker = {
      info: { ...TRACKER_INFO, id: "anilist", capabilities: ["library-sync", "status-sync"] },
      async updateEntry(externalId, update) {
        updateCalls.push({ externalId, ...(update.chaptersRead !== undefined && { chaptersRead: update.chaptersRead }) });
        entries[0]!.chaptersRead = Math.floor(update.chaptersRead ?? 0);
      },
      async getLibrary() {
        return { items: entries };
      },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111
    await lib.markRead("test:s1", "c12", true, "Ch 12", 12);
    await lib.markRead("test:s1", "c12.5", true, "Ch 12.5", 12.5);

    const first = await runtime.syncEntryWithTracker("test", "s1", "anilist");
    expect(first).toEqual({ updated: true, pushed: true, chaptersRead: 12.5, trackerRead: 0 });
    expect(entries[0]!.chaptersRead).toBe(12); // the tracker truncated it

    // Pressing Sync again: the tracker still says 12, but the watermark says it has 12.5, so this
    // settles instead of pushing the same value a second (and third, and fourth) time.
    const second = await runtime.syncEntryWithTracker("test", "s1", "anilist");
    expect(second).toEqual({ updated: true, pushed: false, chaptersRead: 12.5, trackerRead: 12 });
    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 12.5 }]);
  });

  test("a lookup does not lower the watermark to the tracker's truncated echo", async () => {
    const lib = makeLib();
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 } },
      chapters: [ch("c12", 12), ch("c12.5", 12.5)],
    });
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 12 }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1"); // auto-links anilist:111
    await lib.markRead("test:s1", "c12.5", true, "Ch 12.5", 12.5);
    await runtime.syncEntryWithTracker("test", "s1", "anilist"); // pushes 12.5, watermark := 12.5

    // The next sync sees the tracker's 12. Writing that to the link would undo the watermark and
    // make the sync after push 12.5 all over again.
    await runtime.syncEntryWithTracker("test", "s1", "anilist");

    const [link] = await lib.listTrackerLinks("test:s1");
    expect(link).toMatchObject({ chaptersRead: 12.5 });
  });

  test("repairs a stuck finished series: pushes the status alone, sending no progress", async () => {
    // The already-broken entry from the bug report. Everything is read and the watermark is level
    // with local progress, so there is nothing left for a read to trigger — the Sync button has to be
    // able to fix it, which it can only do if a push no longer requires progress to have moved.
    const lib = makeLib();
    const chapters = [ch("c1", 1), ch("c2", 2), ch("c3", 3)];
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 }, status: "completed" },
      chapters,
    });
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      updateCalls,
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 3 }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    for (const c of chapters) await lib.markRead("test:s1", c.id, true, c.name, c.number);
    await lib.updateTrackerLink("test:s1", "anilist", { chaptersRead: 3 });

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    expect(updateCalls).toEqual([{ externalId: 111, status: "completed", finishedAt: TODAY }]);
    expect(res).toMatchObject({ updated: true, pushed: true });
    // The just-pushed status survives the looked-up item, which still says "reading" (it predates us).
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({
      status: "completed",
      chaptersRead: 3,
    });

    // And it doesn't repeat.
    await runtime.syncEntryWithTracker("test", "s1", "anilist");
    expect(updateCalls).toHaveLength(1);
  });

  test("the tracker's own chapter total drives trigger A here, clamping what it pushes", async () => {
    // The manual path builds its decision from the item it just looked up, not from the link — so a
    // total the link has never seen still completes the entry on the very first sync. The bridge
    // calls the series "unknown", so trigger B cannot be what fires.
    const lib = makeLib();
    const chapters = [ch("c1", 1), ch("c2", 2), ch("c3", 3), ch("c4", 4)];
    const bridge = syncBridge({
      details: { id: "s1", title: "Series", externalIds: { anilist: 111 }, status: "unknown" },
      chapters,
    });
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      updateCalls,
      // AniList numbers this series 1–3; the source has a fourth chapter it doesn't know about.
      libraryEntries: [
        { externalId: 111, title: "Series", status: "reading", chaptersRead: 1, totalChapters: 3 },
      ],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    for (const c of chapters) await lib.markRead("test:s1", c.id, true, c.name, c.number);

    const res = await runtime.syncEntryWithTracker("test", "s1", "anilist");

    // 3, not the local 4 — never claim more chapters than the service thinks exist.
    expect(updateCalls).toEqual([
      { externalId: 111, chaptersRead: 3, status: "completed", finishedAt: TODAY },
    ]);
    expect(res).toMatchObject({ updated: true, pushed: true, chaptersRead: 3 });
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({
      chaptersRead: 3,
      totalChapters: 3,
      status: "completed",
    });

    // The clamped value settles: local is still "ahead" at 4 forever, and that must not re-push.
    await runtime.syncEntryWithTracker("test", "s1", "anilist");
    expect(updateCalls).toHaveLength(1);
  });
});

// ── linkTracker — record + push on link ──────────────────────────────────────

describe("linkTracker", () => {
  /** A bridge with no external ids, so nothing auto-links and the explicit call is what's tested. */
  const unlinkedBridge = () =>
    syncBridge({
      details: { id: "s1", title: "Series" },
      chapters: [ch("c1", 1), ch("c2", 2), ch("c3", 3)],
    });

  test("records a tracker that's ahead rather than overwriting it with local progress", async () => {
    // You've read 3 on the service and 1 here, and linking must not report 1. Linking is exactly
    // when the two sides are furthest apart — and the service's 3 stays on the service: nothing
    // local is marked read from it.
    const lib = makeLib();
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      updateCalls,
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 3 }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(unlinkedBridge()),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    expect(await lib.listTrackerLinks("test:s1")).toHaveLength(0);
    await lib.markRead("test:s1", "c1", true, "Ch 1", 1);

    await runtime.linkTracker("test", "s1", "anilist", 111);

    expect(updateCalls).toEqual([]);
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ chaptersRead: 3, status: "reading" });
    const read = new Set((await lib.getProgress("test:s1")).filter((p) => p.read).map((p) => p.chapterId));
    expect(read).toEqual(new Set(["c1"]));
  });

  test("pushes local progress when the newly-linked tracker is behind", async () => {
    // The gap this closes: linking a series you'd already read left the tracker stale until the
    // next read happened to trigger a push.
    const lib = makeLib();
    const updateCalls: PushCall[] = [];
    const tracker = mockTracker("anilist", {
      capabilities: ["library-sync", "status-sync"],
      updateCalls,
      libraryEntries: [{ externalId: 111, title: "Series", status: "reading", chaptersRead: 1, totalChapters: 3 }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(unlinkedBridge()),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");
    for (const c of [ch("c1", 1), ch("c2", 2), ch("c3", 3)]) {
      await lib.markRead("test:s1", c.id, true, c.name, c.number);
    }

    await runtime.linkTracker("test", "s1", "anilist", 111);

    // Reaches the service's total on the way, so it completes in the same push.
    expect(updateCalls).toEqual([{ externalId: 111, chaptersRead: 3, status: "completed", finishedAt: TODAY }]);
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ chaptersRead: 3, totalChapters: 3 });
  });

  test("a tracker that's down still leaves the link — the sync is the bonus, not the point", async () => {
    const lib = makeLib();
    const broken: Tracker = {
      info: { ...TRACKER_INFO, id: "anilist", capabilities: ["library-sync", "status-sync"] },
      async getLibrary() { throw new Error("service down"); },
      async updateEntry() { throw new Error("service down"); },
    };
    const warnings: string[] = [];
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(unlinkedBridge()),
      library: lib,
      trackers: mockTrackerProvider([broken]),
      log: { info() {}, warn: (msg: string) => { warnings.push(msg); }, error() {}, debug() {} },
    });

    await runtime.collectSeries("test", "s1");
    await runtime.linkTracker("test", "s1", "anilist", 111);

    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ externalId: 111 });
    expect(warnings.join(" ")).toContain("tracker link sync failed");
  });

  test("links fine on a runtime with no trackers configured at all", async () => {
    // The link is library state; it predates any tracker being reachable, or even present.
    const lib = makeLib();
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(unlinkedBridge()), library: lib });

    await runtime.collectSeries("test", "s1");
    await runtime.linkTracker("test", "s1", "anilist", 111);

    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ externalId: 111 });
  });
});

// ── backgroundSync — re-link pass ─────────────────────────────────────────────

describe("backgroundSync — re-link", () => {
  test("links an existing entry once a matching tracker is configured", async () => {
    const lib = makeLib();
    const bridge = syncBridge({ details: { id: "s1", title: "Series", externalIds: { anilist: 111 } } });

    // Added BEFORE any tracker existed → no link, but externalIds are persisted.
    const noTrackers = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await noTrackers.collectSeries("test", "s1");
    expect(await lib.listTrackerLinks("test:s1")).toHaveLength(0);

    // A tracker is configured later; backgroundSync wires up the existing entry.
    const withTracker = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([mockTracker("anilist", { capabilities: ["status-sync"] })]),
    });
    // force: add time counts as a chapter sync, so a plain call would skip this fresh entry.
    await withTracker.backgroundSync({ force: true });

    const links = await lib.listTrackerLinks(entryKey("test", "s1"));
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ trackerId: "anilist", externalId: 111 });
  });
});

// ── backgroundSync — resilience ───────────────────────────────────────────────

describe("backgroundSync — best-effort", () => {
  test("an unreachable bridge or failing tracker does not abort the run", async () => {
    const lib = makeLib();
    // Bridge adds fine but throws when listing chapters; tracker throws on getLibrary.
    const bridge: Bridge = {
      info: BRIDGE_INFO,
      async getSeriesDetails() { return { id: "s1", title: "Series", externalIds: { anilist: 111 } }; },
      async getChapters() { throw new Error("network down"); },
    };
    const tracker: Tracker = {
      info: { ...TRACKER_INFO, id: "anilist", capabilities: ["library-sync"] },
      async getLibrary() { throw new Error("tracker 500"); },
    };
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(bridge),
      library: lib,
      trackers: mockTrackerProvider([tracker]),
    });

    await runtime.collectSeries("test", "s1");

    // Should resolve cleanly despite both sources failing.
    const res = await runtime.backgroundSync();
    expect(res).toMatchObject({ updated: 0, newChapters: 0, readSynced: 0 });
  });
});

// ── backgroundSync — series removed from the source ──────────────────────────

describe("backgroundSync — a series the source says is gone", () => {
  /** A library whose clock runs `skew` ms ahead of real time — lets a test age a removal. */
  function goneBridge() {
    const calls = { chapters: 0 };
    const bridge: Bridge = {
      info: BRIDGE_INFO,
      async getSeriesDetails(id: string) { return { id, title: `Series ${id}` }; },
      async getChapters() {
        calls.chapters++;
        throw new Error(seriesGoneMessage("Removed from Test"));
      },
    };
    return { bridge, calls };
  }

  test("records the removal (heard on the chapters call) and stamps the entry checked, so it stops heading every run", async () => {
    const lib = makeLib();
    const { bridge, calls } = goneBridge();
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "S1" });

    await runtime.backgroundSync();
    const item = await lib.getSeries(entryKey("test", "s1"));
    expect(item?.removal).toMatchObject({ reason: "Removed from Test", via: "chapters" });
    expect(item?.removal?.confirmedAt).toBeDefined();
    expect(item?.chaptersSyncedAt).toBeDefined();

    // Confirmed, so the next run leaves it alone until the long window passes.
    await runtime.backgroundSync();
    expect(calls.chapters).toBe(1);
  });

  test("a removal is re-asked only on the long window, even under force", async () => {
    const lib = makeLib();
    const { bridge, calls } = goneBridge();
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    const key = entryKey("test", "s1");
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "S1" });
    await lib.recordSeriesGone(key, "gone", { checked: true, via: "chapters" });
    expect((await lib.getSeries(key))?.removal?.confirmedAt).toBeDefined();

    const res = await runtime.backgroundSync({ force: true });
    expect(calls.chapters).toBe(0);
    expect(res).toMatchObject({ skipped: 1 });

    // Once its window passes it is asked again (in case the source restored it). A negative window:
    // the check stamp was written moments ago.
    await runtime.backgroundSync({ removedStaleMs: -1 });
    expect(calls.chapters).toBe(1);
  });

  test("a series that comes back clears its removal", async () => {
    const lib = makeLib();
    const { bridge, calls } = instrumentedBridge();
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    const key = entryKey("test", "s1");
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "S1" });
    await lib.recordSeriesGone(key, "gone", { via: "chapters" });

    await runtime.backgroundSync();
    expect(calls.get("s1")).toBe(1);
    expect((await lib.getSeries(key))?.removal).toBeUndefined();
  });

  test("an ordinary failure records nothing", async () => {
    const lib = makeLib();
    const bridge: Bridge = {
      info: BRIDGE_INFO,
      async getSeriesDetails(id: string) { return { id, title: id }; },
      async getChapters() { throw new Error("HTTP 404 fetching https://example.test/x"); },
    };
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "S1" });
    await runtime.backgroundSync();
    expect((await lib.getSeries(entryKey("test", "s1")))?.removal).toBeUndefined();
  });
});

// ── backgroundSync — large-library behavior (staleness, concurrency, budget) ──

/**
 * A bridge whose getChapters is instrumented: counts calls per series, tracks the max number of
 * concurrent in-flight calls, and can delay to make timing-sensitive behavior observable.
 */
function instrumentedBridge(opts: { delayMs?: number } = {}) {
  const calls = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  const bridge: Bridge = {
    info: BRIDGE_INFO,
    async getSeriesDetails(id: string) { return { id, title: `Series ${id}` }; },
    async getChapters(seriesId: string) {
      calls.set(seriesId, (calls.get(seriesId) ?? 0) + 1);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      inFlight--;
      return [ch("c1", 1)];
    },
  };
  return { bridge, calls, maxInFlight: () => maxInFlight };
}

/** Seed `n` entries directly through the library so chaptersSyncedAt stays unset (= stale). */
async function seedStaleEntries(lib: Library, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await lib.collectSeries({ bridgeId: "test", seriesId: `s${i}` }, { seriesTitle: `Series ${i}` });
  }
}

describe("backgroundSync — staleness window", () => {
  test("skips entries synced within the window; force overrides", async () => {
    const lib = makeLib();
    const { bridge, calls } = instrumentedBridge();
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });

    // collectSeries seeds chapters → chaptersSyncedAt is fresh.
    await runtime.collectSeries("test", "s1");
    expect(calls.get("s1")).toBe(1);

    const res = await runtime.backgroundSync();
    expect(calls.get("s1")).toBe(1); // untouched — inside the window
    expect(res).toMatchObject({ updated: 0, scanned: 1, skipped: 1, partial: false });

    const forced = await runtime.backgroundSync({ force: true });
    expect(calls.get("s1")).toBe(2);
    expect(forced).toMatchObject({ updated: 1, skipped: 0 });
  });

  test("never-synced entries always qualify", async () => {
    const lib = makeLib();
    const { bridge, calls } = instrumentedBridge();
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 2);

    const res = await runtime.backgroundSync();
    expect(res).toMatchObject({ updated: 2, scanned: 2, skipped: 0 });
    expect(calls.get("s0")).toBe(1);
    expect(calls.get("s1")).toBe(1);

    // A second run finds everything freshly synced.
    const again = await runtime.backgroundSync();
    expect(again).toMatchObject({ updated: 0, skipped: 2 });
  });
});

// ── backgroundSync — batch update check ───────────────────────────────────────

/**
 * A bridge with a bulk `checkForUpdates`, standing in for a backend that answers for many series in
 * one request. `revisions` is the source's current truth per series id — mutate it between runs to
 * simulate a series changing. Records every batch it was asked (so chunking is observable) and every
 * per-series `getChapters` (so the saving is observable).
 */
function batchCheckBridge(opts: {
  revisions: Map<string, { latestChapterId?: string; chapterCount?: number }>;
  /** Series ids the bridge refuses to answer for — the "don't know" case. */
  unanswerable?: Set<string>;
  /** Make the batch call reject, to prove the per-series fallback. */
  fail?: boolean;
}) {
  const batches: string[][] = [];
  const chapterCalls: string[] = [];
  const bridge: Bridge = {
    info: BRIDGE_INFO,
    async getSeriesDetails(id: string) { return { id, title: `Series ${id}` }; },
    async getChapters(seriesId: string) {
      chapterCalls.push(seriesId);
      const n = opts.revisions.get(seriesId)?.chapterCount ?? 1;
      return Array.from({ length: n }, (_, i) => ch(`c${i + 1}`, i + 1));
    },
    async checkForUpdates(seriesIds: string[]) {
      batches.push([...seriesIds]);
      if (opts.fail) throw new Error("bulk endpoint down");
      const out: Record<string, { latestChapterId?: string; chapterCount?: number }> = {};
      for (const id of seriesIds) {
        if (opts.unanswerable?.has(id)) continue;
        const r = opts.revisions.get(id);
        if (r) out[id] = r;
      }
      return out;
    },
  };
  return { bridge, batches, chapterCalls };
}

const rev = (n: number) => ({ latestChapterId: `c${n}`, chapterCount: n });

describe("backgroundSync — batch update check", () => {
  test("first run has no baseline and fetches; the next run skips what the batch says is unchanged", async () => {
    const revisions = new Map([["s0", rev(1)], ["s1", rev(1)]]);
    const lib = makeLib();
    const { bridge, batches, chapterCalls } = batchCheckBridge({ revisions });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 2);

    // No stored revision yet, so nothing is skippable — but the answers become the baseline.
    const first = await runtime.backgroundSync();
    expect(first).toMatchObject({ updated: 2, unchanged: 0 });
    expect(chapterCalls.sort()).toEqual(["s0", "s1"]);
    expect(batches).toEqual([["s0", "s1"]]); // one request covered both series

    // Second run: source reports the same revisions, so no chapter fetch happens at all.
    chapterCalls.length = 0;
    const second = await runtime.backgroundSync({ force: true });
    expect(second).toMatchObject({ updated: 0, unchanged: 2, newChapters: 0 });
    expect(chapterCalls).toEqual([]);
  });

  test("only the series whose revision moved is fetched, and its new chapter is still detected", async () => {
    const revisions = new Map([["s0", rev(1)], ["s1", rev(1)]]);
    const lib = makeLib();
    const { bridge, chapterCalls } = batchCheckBridge({ revisions });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 2);
    await runtime.backgroundSync(); // establish baselines

    revisions.set("s1", rev(2)); // s1 gained a chapter; s0 untouched
    chapterCalls.length = 0;
    const res = await runtime.backgroundSync({ force: true });

    expect(chapterCalls).toEqual(["s1"]);
    expect(res).toMatchObject({ updated: 1, unchanged: 1, newChapters: 1 });
  });

  test("newChapters counts what entered the feed, not what another device's check already had", async () => {
    const revisions = new Map([["s0", rev(1)]]);
    // A store that syncs declines an event it has met from elsewhere.
    class Told extends InMemoryLibraryStore {
      override async putActivity(): Promise<boolean> {
        return false;
      }
    }
    const lib = new Library(new Told());
    const { bridge } = batchCheckBridge({ revisions });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 1);
    await runtime.backgroundSync();

    revisions.set("s0", rev(2));
    const res = await runtime.backgroundSync({ force: true });
    expect(res).toMatchObject({ updated: 1, newChapters: 0 });
  });

  test("behind counts the new chapters of series the reader had unread chapters of", async () => {
    const revisions = new Map([["s0", rev(1)], ["s1", rev(1)]]);
    const lib = makeLib();
    const { bridge } = batchCheckBridge({ revisions });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 2);
    const first = await runtime.backgroundSync(); // baselines: nothing is new
    expect(first.behind).toEqual({ joined: 0, unseen: 0 });

    // s0 is read up to date; s1 was never opened.
    await lib.markRead(entryKey("test", "s0"), "c1", true);
    revisions.set("s0", rev(2));
    revisions.set("s1", rev(2));
    const second = await runtime.backgroundSync({ force: true });
    expect(second).toMatchObject({ newChapters: 2, behind: { joined: 0, unseen: 1 } });

    // s0's new chapter is still unread in the feed, so the next one joins it.
    revisions.set("s0", rev(3));
    const third = await runtime.backgroundSync({ force: true });
    expect(third).toMatchObject({ newChapters: 1, behind: { joined: 1, unseen: 0 } });
  });

  test("markActivityRead passes the caught-up option through to the library", async () => {
    const revisions = new Map([["s0", rev(1)]]);
    const lib = makeLib();
    const { bridge } = batchCheckBridge({ revisions });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 1);
    await runtime.backgroundSync();
    revisions.set("s0", rev(2));
    await runtime.backgroundSync({ force: true }); // c2 lands on a series never opened

    expect(await runtime.markActivityRead("test", "s0", { caughtUpOnly: true })).toEqual({ marked: 0 });
    expect(await runtime.markActivityRead("test", "s0")).toEqual({ marked: 1 });
  });

  test("a series the bridge won't answer for is fetched rather than assumed unchanged", async () => {
    const revisions = new Map([["s0", rev(1)], ["s1", rev(1)]]);
    const lib = makeLib();
    const { bridge, chapterCalls } = batchCheckBridge({ revisions, unanswerable: new Set(["s1"]) });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 2);
    await runtime.backgroundSync();

    chapterCalls.length = 0;
    const res = await runtime.backgroundSync({ force: true });
    // s0 was answered and matches → skipped. s1 is unknown → full fetch, never assumed unchanged.
    expect(chapterCalls).toEqual(["s1"]);
    expect(res).toMatchObject({ unchanged: 1, updated: 1 });
  });

  test("a failing batch call falls back to fetching every candidate", async () => {
    const revisions = new Map([["s0", rev(1)], ["s1", rev(1)]]);
    const lib = makeLib();
    const { bridge, chapterCalls } = batchCheckBridge({ revisions, fail: true });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 2);

    const res = await runtime.backgroundSync();
    expect(chapterCalls.sort()).toEqual(["s0", "s1"]);
    expect(res).toMatchObject({ updated: 2, unchanged: 0 });
  });

  test("a bridge with no checkForUpdates behaves exactly as before", async () => {
    const lib = makeLib();
    const { bridge, calls } = instrumentedBridge();
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 2);

    await runtime.backgroundSync();
    const res = await runtime.backgroundSync({ force: true });
    expect(res).toMatchObject({ updated: 2, unchanged: 0 });
    expect(calls.get("s0")).toBe(2); // fetched on both runs — no batch to skip it
  });

  test("chunks the batch so a bridge never sees more ids than the contract promises", async () => {
    const revisions = new Map(Array.from({ length: 250 }, (_, i) => [`s${i}`, rev(1)] as const));
    const lib = makeLib();
    const { bridge, batches } = batchCheckBridge({ revisions });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 250);

    await runtime.backgroundSync();
    expect(batches.length).toBe(3); // 100 + 100 + 50, not 250 separate requests
    expect(Math.max(...batches.map((b) => b.length))).toBeLessThanOrEqual(MAX_UPDATE_CHECK_BATCH);
    expect(batches.flat().sort()).toEqual([...revisions.keys()].sort());
  });

  test("a skipped entry still counts as checked, so it doesn't monopolize the next run", async () => {
    const revisions = new Map([["s0", rev(1)]]);
    const lib = makeLib();
    const { bridge } = batchCheckBridge({ revisions });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 1);
    await runtime.backgroundSync();

    const before = (await lib.getLibrary())[0]!.chaptersSyncedAt;
    await new Promise((r) => setTimeout(r, 2));
    await runtime.backgroundSync({ force: true }); // skipped via the batch check
    const after = (await lib.getLibrary())[0]!.chaptersSyncedAt;

    expect(after).toBeGreaterThan(before!);
    // An unforced run now finds it inside the staleness window, i.e. it moved out of the queue.
    expect(await runtime.backgroundSync()).toMatchObject({ skipped: 1, unchanged: 0 });
  });
});

describe("backgroundSync — series-detail refresh", () => {
  /** A bridge whose publication status can change between syncs, counting detail fetches. */
  function statusBridge(status: () => SeriesInfo["status"]) {
    let detailCalls = 0;
    const bridge: Bridge = {
      info: BRIDGE_INFO,
      async getSeriesDetails() {
        detailCalls++;
        return { id: "s1", title: "Series", status: status() };
      },
      async getChapters() { return [ch("c1", 1)]; },
    };
    return { bridge, calls: () => detailCalls };
  }

  test("re-fetches an ongoing series' detail once the cache goes stale, catching that it finished", async () => {
    // Without this, a series added while ongoing is never *known* to have finished unless the user
    // opens its page — so its tracker sits on "Reading" indefinitely.
    const lib = makeLib();
    let status: SeriesInfo["status"] = "ongoing";
    const { bridge, calls } = statusBridge(() => status);
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });

    await runtime.collectSeries("test", "s1");
    expect(calls()).toBe(1);

    // Inside the window, the cached answer stands — this is the common path, and re-fetching here
    // would double every background sync's request count.
    await runtime.backgroundSync({ force: true });
    expect(calls()).toBe(1);

    // Now treat the cache as stale (a zero window makes any cached age qualify).
    status = "completed";
    await runtime.backgroundSync({ force: true, detailStaleMs: 0 });

    expect(calls()).toBe(2);
    expect((await lib.getCachedDetail("test:s1"))?.info.status).toBe("completed");
  });

  test("a terminal status is never re-fetched — 'completed' cannot go stale", async () => {
    const lib = makeLib();
    const { bridge, calls } = statusBridge(() => "completed");
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });

    await runtime.collectSeries("test", "s1");
    await runtime.backgroundSync({ force: true, detailStaleMs: 0 });

    expect(calls()).toBe(1);
  });

  test("an entry with no cached detail gets one, whatever the window says", async () => {
    const lib = makeLib();
    const { bridge, calls } = statusBridge(() => "ongoing");
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });

    // Seeded straight into the library (a favourites import), so nothing was ever cached.
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "Series" });
    expect(await lib.getCachedDetail("test:s1")).toBeUndefined();

    await runtime.backgroundSync();

    expect(calls()).toBe(1);
    expect((await lib.getCachedDetail("test:s1"))?.info.status).toBe("ongoing");
  });

  test("a failing detail fetch never aborts the entry's sync", async () => {
    const lib = makeLib();
    const bridge: Bridge = {
      info: BRIDGE_INFO,
      async getSeriesDetails() { throw new Error("source down"); },
      async getChapters() { return [ch("c1", 1), ch("c2", 2)]; },
    };
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "Series" });

    const res = await runtime.backgroundSync();

    expect(res).toMatchObject({ updated: 1 });
    expect((await lib.getSeries("test:s1"))?.knownChapters).toHaveLength(2);
  });
});

describe("backgroundSync — bounded concurrency", () => {
  test("at most `concurrency` entries sync in parallel", async () => {
    const lib = makeLib();
    const { bridge, maxInFlight } = instrumentedBridge({ delayMs: 10 });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 6);

    await runtime.backgroundSync({ concurrency: 2 });
    expect(maxInFlight()).toBeGreaterThan(1); // actually parallel…
    expect(maxInFlight()).toBeLessThanOrEqual(2); // …but bounded
  });
});

describe("backgroundSync — time budget", () => {
  test("stops starting entries past the budget and resumes stalest-first next run", async () => {
    const lib = makeLib();
    const { bridge, calls } = instrumentedBridge({ delayMs: 20 });
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 3);

    // Budget expires during the first entry → exactly one synced, run reports partial.
    const first = await runtime.backgroundSync({ concurrency: 1, budgetMs: 1 });
    expect(first.partial).toBe(true);
    expect(first.updated).toBe(1);

    // Next run (no budget) picks up the two remaining never-synced entries — not the synced one.
    const second = await runtime.backgroundSync({ concurrency: 1 });
    expect(second).toMatchObject({ updated: 2, skipped: 1, partial: false });
    const total = [...calls.values()].reduce((a, b) => a + b, 0);
    expect(total).toBe(3); // every entry synced exactly once across both runs
  });
});

describe("backgroundSync — unavailable bridges", () => {
  // Series from an uninstalled bridge never sync, so nothing moves them off the front of the
  // stalest-first queue. Left in, they'd take a short background window's one slot every run.
  test("series whose bridge won't load are left out, so a real one gets the slot", async () => {
    const lib = makeLib();
    const { bridge, calls } = instrumentedBridge();
    let goneAsked = 0;
    const runtime = new ComicalRuntime({
      bridges: {
        get: async (id) => {
          if (id === "test") return bridge;
          goneAsked++;
          throw new Error(`bridge not found: ${id}`);
        },
      },
      library: lib,
    });
    await runtime.collectSeries("test", "real"); // synced once — older than the window below
    calls.clear();
    // Never synced, so they sort ahead of "real".
    await lib.collectSeries({ bridgeId: "gone", seriesId: "o1" }, { seriesTitle: "Orphan 1" });
    await lib.collectSeries({ bridgeId: "gone", seriesId: "o2" }, { seriesTitle: "Orphan 2" });
    await new Promise((r) => setTimeout(r, 2));

    const res = await runtime.backgroundSync({ concurrency: 1, budgetMs: 0, staleMs: 1 });

    expect(calls.get("real")).toBe(1);
    expect(res).toMatchObject({ updated: 1, scanned: 3, skipped: 2, unavailable: 2 });
    expect(goneAsked).toBe(1); // resolved once per run, not once per series
    // Nothing was written for them: still never-synced, so first in line after a reinstall.
    expect((await lib.getSeries("gone:o1"))?.chaptersSyncedAt).toBeUndefined();
  });

  test("an available library reports none unavailable", async () => {
    const lib = makeLib();
    const { bridge } = instrumentedBridge();
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib });
    await seedStaleEntries(lib, 2);
    expect(await runtime.backgroundSync()).toMatchObject({ updated: 2, skipped: 0, unavailable: 0 });
  });
});

describe("backgroundSync — direct bridges", () => {
  // A direct (page-flat) series has no chapter list, so it can never produce activity and is never
  // stamped synced — left in, it would head the stalest-first queue on every run.
  function directBridge() {
    let detailCalls = 0;
    const bridge: Bridge = {
      info: { ...BRIDGE_INFO, id: "flat", capabilities: ["direct"] },
      async getSeriesDetails(id: string) {
        detailCalls++;
        return { id, title: `Flat ${id}` };
      },
    };
    return { bridge, detailCalls: () => detailCalls };
  }

  test("direct series are left out, so a chaptered one gets the slot", async () => {
    const lib = makeLib();
    const { bridge, calls } = instrumentedBridge();
    const flat = directBridge();
    let flatAsked = 0;
    const runtime = new ComicalRuntime({
      bridges: {
        get: async (id) => {
          if (id === "test") return bridge;
          flatAsked++;
          return flat.bridge;
        },
      },
      library: lib,
    });
    await runtime.collectSeries("test", "real"); // synced once — older than the window below
    calls.clear();
    // Never synced, so they'd sort ahead of "real".
    await lib.collectSeries({ bridgeId: "flat", seriesId: "d1" }, { seriesTitle: "Flat 1" });
    await lib.collectSeries({ bridgeId: "flat", seriesId: "d2" }, { seriesTitle: "Flat 2" });
    await new Promise((r) => setTimeout(r, 2));

    const res = await runtime.backgroundSync({ concurrency: 1, budgetMs: 0, staleMs: 1 });

    expect(calls.get("real")).toBe(1);
    expect(res).toMatchObject({ updated: 1, newChapters: 0, scanned: 3, skipped: 2, unavailable: 0 });
    expect(flatAsked).toBe(1); // resolved once per run, not once per series
    expect(flat.detailCalls()).toBe(0); // no per-entry pass at all, so no detail refresh either
  });

  test("a library of only direct series syncs nothing, even when forced", async () => {
    const lib = makeLib();
    const flat = directBridge();
    const runtime = new ComicalRuntime({ bridges: mockBridgeProvider(flat.bridge), library: lib });
    await lib.collectSeries({ bridgeId: "flat", seriesId: "d1" }, { seriesTitle: "Flat 1" });

    const res = await runtime.backgroundSync({ force: true });

    expect(res).toMatchObject({ updated: 0, newChapters: 0, scanned: 1, skipped: 1, unavailable: 0 });
    expect(flat.detailCalls()).toBe(0);
  });
});

// ── searchTracker — the "link tracker" UI flow ────────────────────────────────
// Directly exercises the method the tracker-link search calls. Its "no trackers configured" guard
// is the exact error the on-device runtime once threw (see host-rn's install-trackers.test.ts): a
// runtime built without a tracker provider, so a passing runtime-layer test here plus the install-
// layer test there fence the bug from both ends.

describe("searchTracker", () => {
  test("returns a search-capable tracker's results", async () => {
    const tracker = mockTracker("anilist", {
      capabilities: ["search"],
      searchResults: [{ externalId: 42, title: "Blame!" }],
    });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(mockBridge({ id: "s1", title: "x" })),
      library: makeLib(),
      trackers: mockTrackerProvider([tracker]),
    });

    const res = await runtime.searchTracker("anilist", "blame");
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({ externalId: 42, title: "Blame!" });
  });

  test("throws 'no trackers configured' when the runtime has no tracker provider", async () => {
    // The literal on-device regression: list/settings/connect went through the router's
    // TrackerManager, but search routes through this runtime, which was built trackers-unaware.
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(mockBridge({ id: "s1", title: "x" })),
      library: makeLib(),
    });
    await expect(runtime.searchTracker("anilist", "blame")).rejects.toThrow(/no trackers configured/);
  });

  test("throws when the tracker lacks the search capability", async () => {
    const tracker = mockTracker("anilist", { capabilities: ["library-sync"] });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(mockBridge({ id: "s1", title: "x" })),
      library: makeLib(),
      trackers: mockTrackerProvider([tracker]),
    });
    await expect(runtime.searchTracker("anilist", "blame")).rejects.toThrow(/does not support search/);
  });

  test("propagates an unknown tracker id from the provider", async () => {
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(mockBridge({ id: "s1", title: "x" })),
      library: makeLib(),
      trackers: mockTrackerProvider([mockTracker("anilist", { capabilities: ["search"] })]),
    });
    await expect(runtime.searchTracker("mal", "blame")).rejects.toThrow(/not found/);
  });
});

// ── Favorites import ─────────────────────────────────────────────────────────

/** A bridge whose favorites are served from a fixed list, paged `perPage` at a time. */
function favoritesBridge(favorites: SeriesEntry[], perPage = 100): Bridge {
  return {
    info: { ...BRIDGE_INFO, capabilities: ["favorites"] },
    async getSeriesDetails() { return { id: "x", title: "x" }; },
    async getFavorites(req) {
      const page = cursorPage(req);
      const start = (page - 1) * perPage;
      const items = favorites.slice(start, start + perPage);
      return { items, nextCursor: pageCursor(page + 1, start + perPage < favorites.length) };
    },
  };
}

/** A bridge that claims favorites but pages forever — the runaway cursor chain the cap guards. */
function endlessFavoritesBridge(): Bridge {
  return {
    info: { ...BRIDGE_INFO, capabilities: ["favorites"] },
    async getSeriesDetails() { return { id: "x", title: "x" }; },
    async getFavorites(req) {
      const page = cursorPage(req);
      return { items: [{ id: `s${page}`, title: `Series ${page}` }], nextCursor: pageCursor(page + 1, true) };
    },
  };
}

function favoritesRuntime(bridge: Bridge, library: Library) {
  return new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library });
}

describe("cover aspect reaches the library", () => {
  test("collectSeries keeps the caller's aspect, or takes the fetched detail's along with its cover", async () => {
    const lib = makeLib();
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(mockBridge({ id: "s1", title: "One", thumbnailUrl: "http://x/d.jpg", thumbnailAspect: 1.4 })),
      library: lib,
    });
    await runtime.collectSeries("test", "s1");
    expect((await lib.getSeries("test:s1"))?.thumbnailAspect).toBe(1.4);

    await runtime.collectSeries("test", "s2", { seriesTitle: "Two", thumbnailUrl: "http://x/2.jpg", thumbnailAspect: 0.7 });
    expect((await lib.getSeries("test:s2"))?.thumbnailAspect).toBe(0.7);
  });

  test("a favorites import carries each favorite's aspect, from the bridge or the confirmed selection", async () => {
    const lib = makeLib();
    const runtime = favoritesRuntime(
      favoritesBridge([
        { id: "s1", title: "First", thumbnailUrl: "http://x/1.jpg", thumbnailAspect: 0.7 },
        { id: "s2", title: "Second", thumbnailUrl: "http://x/2.jpg" },
      ]),
      lib,
    );
    const preview = await runtime.previewBridgeFavoritesImport("test");
    expect(preview.items.map((i) => i.thumbnailAspect)).toEqual([0.7, undefined]);

    await runtime.importBridgeFavorites("test");
    expect((await lib.getSeries("test:s1"))?.thumbnailAspect).toBe(0.7);
    expect((await lib.getSeries("test:s2"))?.thumbnailAspect).toBeUndefined();

    await runtime.importBridgeFavorites("test", [{ seriesId: "s3", title: "Third", thumbnailUrl: "http://x/3.jpg", thumbnailAspect: 1.2 }]);
    expect((await lib.getSeries("test:s3"))?.thumbnailAspect).toBe(1.2);
  });
});

describe("cover hints reach the library", () => {
  test("collectSeries keeps the caller's hints, or takes the fetched detail's", async () => {
    const lib = makeLib();
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(mockBridge({ id: "s1", title: "One", coverForm: "scroll", readingDirection: "vertical" })),
      library: lib,
    });
    await runtime.collectSeries("test", "s1");
    let item = await lib.getSeries("test:s1");
    expect(item?.coverForm).toBe("scroll");
    expect(item?.readingDirection).toBe("vertical");

    await runtime.collectSeries("test", "s2", { seriesTitle: "Two", coverForm: "sheets" });
    item = await lib.getSeries("test:s2");
    expect(item?.coverForm).toBe("sheets");
    expect(item?.readingDirection).toBeUndefined();
  });

  test("a favorites import carries each favorite's hints, from the bridge or the confirmed selection", async () => {
    const lib = makeLib();
    const runtime = favoritesRuntime(
      favoritesBridge([
        { id: "s1", title: "First", coverForm: "issue", readingDirection: "rtl" },
        { id: "s2", title: "Second" },
      ]),
      lib,
    );
    const preview = await runtime.previewBridgeFavoritesImport("test");
    expect(preview.items.map((i) => i.coverForm)).toEqual(["issue", undefined]);

    await runtime.importBridgeFavorites("test");
    expect((await lib.getSeries("test:s1"))?.coverForm).toBe("issue");
    expect((await lib.getSeries("test:s1"))?.readingDirection).toBe("rtl");
    expect((await lib.getSeries("test:s2"))?.coverForm).toBeUndefined();

    await runtime.importBridgeFavorites("test", [{ seriesId: "s3", title: "Third", coverForm: "sheets" }]);
    expect((await lib.getSeries("test:s3"))?.coverForm).toBe("sheets");
  });
});

describe("previewBridgeFavoritesImport", () => {
  test("classifies each favorite as new / in-library / duplicate", async () => {
    const lib = makeLib();
    // Already here from THIS bridge → in-library. Already here from ANOTHER bridge → duplicate.
    await lib.collectSeries({ bridgeId: "test", seriesId: "s2" }, { seriesTitle: "Second" });
    await lib.collectSeries({ bridgeId: "other", seriesId: "x9" }, { seriesTitle: "third!" });

    const runtime = favoritesRuntime(
      favoritesBridge([
        { id: "s1", title: "First", thumbnailUrl: "http://x/1.jpg" },
        { id: "s2", title: "Second" },
        { id: "s3", title: "Third" },
      ]),
      lib,
    );

    const preview = await runtime.previewBridgeFavoritesImport("test");
    expect(preview.truncated).toBe(false);
    expect(preview.items.map((i) => i.status)).toEqual(["new", "in-library", "duplicate"]);
    expect(preview.items[0]!.thumbnailUrl).toBe("http://x/1.jpg");
    expect(preview.items[2]!.matches).toEqual([
      { key: entryKey("other", "x9"), bridgeId: "other", seriesId: "x9", title: "third!" },
    ]);
  });

  test("a same-bridge title twin is NOT a duplicate — it is a different series", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "test", seriesId: "already" }, { seriesTitle: "Twin" });

    const runtime = favoritesRuntime(favoritesBridge([{ id: "fresh", title: "Twin" }]), lib);
    const preview = await runtime.previewBridgeFavoritesImport("test");
    expect(preview.items[0]!.status).toBe("new");
    expect(preview.items[0]!.matches).toBeUndefined();
  });

  test("reports every matching source when a title exists on several bridges", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "a", seriesId: "1" }, { seriesTitle: "Shared Title" });
    await lib.collectSeries({ bridgeId: "b", seriesId: "2" }, { seriesTitle: "shared-title" });

    const runtime = favoritesRuntime(favoritesBridge([{ id: "c1", title: "SHARED TITLE" }]), lib);
    const preview = await runtime.previewBridgeFavoritesImport("test");
    expect(preview.items[0]!.status).toBe("duplicate");
    expect(preview.items[0]!.matches?.map((m) => m.bridgeId).sort()).toEqual(["a", "b"]);
  });

  test("walks every page, and flags truncation when the page cap stops it", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: `s${i}`, title: `Series ${i}` }));
    const paged = await favoritesRuntime(favoritesBridge(many, 10), makeLib()).previewBridgeFavoritesImport("test");
    expect(paged.items).toHaveLength(25);
    expect(paged.truncated).toBe(false);

    const runaway = await favoritesRuntime(endlessFavoritesBridge(), makeLib()).previewBridgeFavoritesImport("test");
    expect(runaway.truncated).toBe(true);
    expect(runaway.items).toHaveLength(50); // MAX_FAVORITE_PAGES, one item per page
  });

  test("writes nothing to the library", async () => {
    const lib = makeLib();
    await favoritesRuntime(favoritesBridge([{ id: "s1", title: "First" }]), lib).previewBridgeFavoritesImport("test");
    expect(await lib.getLibrary()).toHaveLength(0);
  });

  test("throws when the bridge has no favorites", async () => {
    const runtime = favoritesRuntime(mockBridge({ id: "s1", title: "x" }), makeLib());
    await expect(runtime.previewBridgeFavoritesImport("test")).rejects.toThrow(/does not support favorites/);
  });
});

describe("importBridgeFavorites", () => {
  test("with no selection, imports every favorite not already present", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "test", seriesId: "s2" }, { seriesTitle: "Second" });
    const runtime = favoritesRuntime(
      favoritesBridge([{ id: "s1", title: "First" }, { id: "s2", title: "Second" }, { id: "s3", title: "Third" }], 2),
      lib,
    );

    expect(await runtime.importBridgeFavorites("test")).toEqual({ imported: 2, skipped: 1, linked: 0 });
    expect(await lib.getLibrary()).toHaveLength(3);
  });

  test("with a selection, imports exactly those — and never re-fetches favorites", async () => {
    const lib = makeLib();
    let fetches = 0;
    const bridge: Bridge = {
      info: { ...BRIDGE_INFO, capabilities: ["favorites"] },
      async getSeriesDetails() { return { id: "x", title: "x" }; },
      async getFavorites() {
        fetches++;
        return { items: [{ id: "s1", title: "First" }] };
      },
    };

    const result = await favoritesRuntime(bridge, lib).importBridgeFavorites("test", [
      { seriesId: "s1", title: "First", thumbnailUrl: "http://x/1.jpg" },
    ]);
    expect(result).toEqual({ imported: 1, skipped: 0, linked: 0 });
    expect(fetches).toBe(0);
    expect((await lib.getSeries(entryKey("test", "s1")))?.thumbnailUrl).toBe("http://x/1.jpg");
  });

  test("linkTo groups the new source with the existing entry, which stays primary", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "other", seriesId: "x9" }, { seriesTitle: "Shared" });
    const existingKey = entryKey("other", "x9");

    const result = await favoritesRuntime(favoritesBridge([]), lib).importBridgeFavorites("test", [
      { seriesId: "s1", title: "Shared", linkTo: existingKey },
    ]);
    expect(result).toEqual({ imported: 1, skipped: 0, linked: 1 });

    const group = await lib.getGroup(entryKey("test", "s1"));
    expect(group?.primaryKey).toBe(existingKey);
    expect(group?.memberKeys.sort()).toEqual([existingKey, entryKey("test", "s1")].sort());
  });

  test("a link target removed since the preview still leaves the import committed", async () => {
    const lib = makeLib();
    const result = await favoritesRuntime(favoritesBridge([]), lib).importBridgeFavorites("test", [
      { seriesId: "s1", title: "Shared", linkTo: entryKey("other", "gone") },
    ]);
    expect(result).toEqual({ imported: 1, skipped: 0, linked: 0 });
    expect(await lib.isCollected(entryKey("test", "s1"))).toBe(true);
  });

  test("collectionIds files new imports and leaves an existing series' collections alone", async () => {
    const lib = makeLib();
    const { id: mine } = await lib.createCollection("Mine");
    const { id: dflt } = await lib.createCollection("Default");
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "First", collectionIds: [mine] });

    const result = await favoritesRuntime(favoritesBridge([]), lib).importBridgeFavorites(
      "test",
      [{ seriesId: "s1", title: "First" }, { seriesId: "s2", title: "Second" }],
      { collectionIds: [dflt] },
    );
    expect(result).toEqual({ imported: 1, skipped: 1, linked: 0 });
    expect((await lib.getSeries(entryKey("test", "s1")))?.collectionIds).toEqual([mine]);
    expect((await lib.getSeries(entryKey("test", "s2")))?.collectionIds).toEqual([dflt]);
  });

  test("skips a selected series that is already in the library", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "First" });
    const result = await favoritesRuntime(favoritesBridge([]), lib).importBridgeFavorites("test", [
      { seriesId: "s1", title: "First" },
    ]);
    expect(result).toEqual({ imported: 0, skipped: 1, linked: 0 });
  });

  test("an empty selection imports nothing (and does NOT fall back to importing everything)", async () => {
    const lib = makeLib();
    const runtime = favoritesRuntime(favoritesBridge([{ id: "s1", title: "First" }]), lib);
    expect(await runtime.importBridgeFavorites("test", [])).toEqual({ imported: 0, skipped: 0, linked: 0 });
    expect(await lib.getLibrary()).toHaveLength(0);
  });

  test("throws when the bridge has no favorites and no selection was given", async () => {
    const runtime = favoritesRuntime(mockBridge({ id: "s1", title: "x" }), makeLib());
    await expect(runtime.importBridgeFavorites("test")).rejects.toThrow(/does not support favorites/);
  });
});

// ── Tracker import ────────────────────────────────────────────────────────────

/**
 * A bridge with a searchable catalog: `getSearchResults` is a case-insensitive substring match over
 * titles (in catalog order), and `getSeriesDetails` returns the full record — alt titles and
 * external ids included — so the resolve step's "confirm via details" path has something to find.
 */
function catalogBridge(
  catalog: Array<Partial<SeriesInfo> & { id: string; title: string }>,
  chapters: Record<string, Chapter[]> = {},
  opts: { searchCalls?: string[]; detailCalls?: string[] } = {},
): Bridge {
  return {
    info: { ...BRIDGE_INFO, capabilities: ["search"] },
    async getSeriesDetails(id) {
      opts.detailCalls?.push(id);
      const hit = catalog.find((s) => s.id === id);
      if (!hit) throw new Error(`no such series: ${id}`);
      return hit;
    },
    async getSearchResults(req) {
      opts.searchCalls?.push(req.text ?? "");
      const q = (req.text ?? "").toLowerCase();
      return { items: catalog.filter((s) => s.title.toLowerCase().includes(q)).map(({ id, title }) => ({ id, title })) };
    },
    async getChapters(id) { return chapters[id] ?? []; },
  };
}

/** A list-capable tracker (the import needs `library-sync`) that also captures pushes. */
function listTracker(entries: TrackerLibraryEntry[], updateCalls: PushCall[] = []): Tracker {
  return mockTracker("anilist", { capabilities: ["library-sync", "status-sync"], libraryEntries: entries, updateCalls });
}

function importRuntime(bridge: Bridge, lib: Library, tracker: Tracker) {
  return new ComicalRuntime({ bridges: mockBridgeProvider(bridge), library: lib, trackers: mockTrackerProvider([tracker]) });
}

const readIds = async (lib: Library, key: string) =>
  new Set((await lib.getProgress(key)).filter((p) => p.read).map((p) => p.chapterId));

describe("previewTrackerImport", () => {
  test("classifies each entry: linked / in-library (by external id, title, alt title) / none", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "test", seriesId: "linked" }, { seriesTitle: "Linked One" });
    await lib.linkTracker("test:linked", "anilist", 1);
    await lib.collectSeries({ bridgeId: "test", seriesId: "byid" }, { seriesTitle: "Totally Different Name", externalIds: { anilist: 2 } });
    await lib.collectSeries({ bridgeId: "test", seriesId: "bytitle" }, { seriesTitle: "Berserk" });
    // Matched through the SOURCE's alternate title (cached detail) against the tracker's title.
    await lib.collectSeries({ bridgeId: "test", seriesId: "byalt" }, { seriesTitle: "Yokohama Kaidashi Kikou" });
    await lib.cacheSeriesDetail("test:byalt", { id: "byalt", title: "Yokohama Kaidashi Kikou", altTitles: ["Record of a Yokohama Shopping Trip"] });
    // Matched through the TRACKER's alternate title against the source's title.
    await lib.collectSeries({ bridgeId: "test", seriesId: "bytrackeralt" }, { seriesTitle: "Hoshi no Samidare" });
    await lib.markRead("test:bytitle", "c7", true, "Ch 7", 7);

    const runtime = importRuntime(mockBridge({ id: "x", title: "x" }), lib, listTracker([
      { externalId: 1, title: "Linked One", status: "reading", chaptersRead: 10 },
      { externalId: 2, title: "By Id", status: "completed", chaptersRead: 100, totalChapters: 100 },
      { externalId: 3, title: "BERSERK", status: "reading", chaptersRead: 300, thumbnailUrl: "http://x/3.jpg" },
      { externalId: 4, title: "Record of a Yokohama Shopping Trip", status: "planning" },
      { externalId: 5, title: "Lucifer and the Biscuit Hammer", altTitles: ["Hoshi no Samidare"], status: "on_hold", chaptersRead: 3 },
      { externalId: 6, title: "Nowhere To Be Found", status: "reading", chaptersRead: 2 },
    ]));

    const preview = await runtime.previewTrackerImport("anilist");
    expect(preview.truncated).toBe(false);
    expect(preview.items.map((i) => i.match)).toEqual(["linked", "in-library", "in-library", "in-library", "in-library", "none"]);
    expect(preview.items[1]!.entries).toEqual([{ key: "test:byid", bridgeId: "test", seriesId: "byid", title: "Totally Different Name", localRead: 0 }]);
    expect(preview.items[2]!.entries).toEqual([{ key: "test:bytitle", bridgeId: "test", seriesId: "bytitle", title: "Berserk", localRead: 7 }]);
    expect(preview.items[2]).toMatchObject({ chaptersRead: 300, thumbnailUrl: "http://x/3.jpg", status: "reading" });
    expect(preview.items[3]!.entries!.map((e) => e.seriesId)).toEqual(["byalt"]);
    expect(preview.items[4]!.entries!.map((e) => e.seriesId)).toEqual(["bytrackeralt"]);
    expect(preview.items[4]!.altTitles).toEqual(["Hoshi no Samidare"]);
    expect(preview.items[5]!.entries).toBeUndefined();
  });

  test("a series already linked to ANOTHER entry of this tracker is never offered as a title match", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "Twin" });
    await lib.linkTracker("test:s1", "anilist", 99);

    const runtime = importRuntime(mockBridge({ id: "x", title: "x" }), lib, listTracker([
      { externalId: 1, title: "Twin", status: "reading" },
    ]));
    const preview = await runtime.previewTrackerImport("anilist");
    expect(preview.items[0]!.match).toBe("none");
  });

  test("reports every matching library series (cross-bridge copies), each once", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "a", seriesId: "s1" }, { seriesTitle: "Same", externalIds: { anilist: 1 } });
    await lib.collectSeries({ bridgeId: "b", seriesId: "s2" }, { seriesTitle: "same!" });

    const runtime = importRuntime(mockBridge({ id: "x", title: "x" }), lib, listTracker([
      { externalId: 1, title: "Same", status: "reading" },
    ]));
    const preview = await runtime.previewTrackerImport("anilist");
    expect(preview.items[0]!.entries!.map((e) => e.key)).toEqual(["a:s1", "b:s2"]);
  });

  test("pages the tracker list and flags truncation at the page cap", async () => {
    const lib = makeLib();
    const endless: Tracker = {
      info: { ...TRACKER_INFO, capabilities: ["library-sync"] },
      async getLibrary(req) {
        const page = cursorPage(req);
        return { items: [{ externalId: page, title: `Entry ${page}`, status: "reading" as const }], nextCursor: pageCursor(page + 1, true) };
      },
    };
    const runtime = importRuntime(mockBridge({ id: "x", title: "x" }), lib, endless);
    const preview = await runtime.previewTrackerImport("anilist");
    expect(preview.truncated).toBe(true);
    expect(preview.items.length).toBe(50);
  });

  test("rejects a tracker without library-sync", async () => {
    const runtime = importRuntime(mockBridge({ id: "x", title: "x" }), makeLib(), mockTracker("anilist", { capabilities: ["status-sync"] }));
    await expect(runtime.previewTrackerImport("anilist")).rejects.toThrow(/does not support library-sync/);
  });
});

describe("resolveTrackerImport", () => {
  const CATALOG = [
    { id: "b1", title: "Berserk" },
    { id: "b2", title: "Berserk Colored" },
    { id: "b3", title: "Berserk Deluxe" },
    { id: "b4", title: "Berserk Guidebook" },
    { id: "b5", title: "Berserk Max" },
    { id: "k1", title: "Yokohama Kaidashi Kikou", altTitles: ["Record of a Yokohama Shopping Trip"] },
    { id: "m1", title: "Mushishi Gaiden", externalIds: { anilist: 42 } },
    { id: "h1", title: "Hoshi no Samidare" },
  ];

  test("accepts an exact title hit; the rest become candidates, capped at three", async () => {
    const runtime = importRuntime(catalogBridge(CATALOG), makeLib(), listTracker([]));
    const [res] = await runtime.resolveTrackerImport("anilist", "test", [{ externalId: 1, title: "BERSERK" }]);
    expect(res!.exact?.id).toBe("b1");
    expect(res!.candidates.map((c) => c.id)).toEqual(["b2", "b3", "b4"]);
  });

  test("confirms the top hit through its details: tracker id in externalIds", async () => {
    const detailCalls: string[] = [];
    const runtime = importRuntime(catalogBridge(CATALOG, {}, { detailCalls }), makeLib(), listTracker([]));
    const [res] = await runtime.resolveTrackerImport("anilist", "test", [{ externalId: 42, title: "Mushishi" }]);
    expect(res!.exact?.id).toBe("m1");
    expect(res!.candidates).toEqual([]);
    expect(detailCalls).toEqual(["m1"]);
  });

  test("confirms the top hit through its details: an alternate title names the entry", async () => {
    const runtime = importRuntime(catalogBridge(CATALOG), makeLib(), listTracker([]));
    const [res] = await runtime.resolveTrackerImport("anilist", "test", [{ externalId: 7, title: "Yokohama Kaidashi", altTitles: ["Record of a Yokohama Shopping Trip"] }]);
    // "Yokohama Kaidashi" finds k1 but is not its title; k1's alt title is the entry's → confirmed.
    expect(res!.exact?.id).toBe("k1");
    expect(res!.candidates).toEqual([]);
  });

  test("the tracker's alternate title matches a source title directly", async () => {
    const runtime = importRuntime(catalogBridge(CATALOG), makeLib(), listTracker([]));
    const [res] = await runtime.resolveTrackerImport("anilist", "test", [{ externalId: 5, title: "Hoshi no Samidare!!", altTitles: ["Hoshi no Samidare"] }]);
    expect(res!.exact?.id).toBe("h1");
  });

  test("no exact hit and details don't confirm → candidates only; nothing found → empty", async () => {
    const searchCalls: string[] = [];
    const runtime = importRuntime(catalogBridge(CATALOG, {}, { searchCalls }), makeLib(), listTracker([]));
    const [near, none] = await runtime.resolveTrackerImport("anilist", "test", [
      { externalId: 1, title: "Berserk Col" },
      { externalId: 2, title: "Nothing Here", altTitles: ["Also Nothing"] },
    ]);
    expect(near!.exact).toBeUndefined();
    expect(near!.candidates.map((c) => c.id)).toEqual(["b2"]);
    expect(none!.exact).toBeUndefined();
    expect(none!.candidates).toEqual([]);
    // The empty first page was retried once under the first alternate title.
    expect(searchCalls).toEqual(["Berserk Col", "Nothing Here", "Also Nothing"]);
  });

  test("a failing search reports on that entry only; the batch still resolves", async () => {
    const bridge = catalogBridge(CATALOG);
    const flaky: Bridge = {
      ...bridge,
      async getSearchResults(req) {
        if (req.text === "boom") throw new Error("source down");
        return bridge.getSearchResults!(req);
      },
    };
    const runtime = importRuntime(flaky, makeLib(), listTracker([]));
    const [bad, good] = await runtime.resolveTrackerImport("anilist", "test", [
      { externalId: 1, title: "boom" },
      { externalId: 2, title: "Berserk" },
    ]);
    expect(bad).toEqual({ externalId: 1, candidates: [], error: "source down" });
    expect(good!.exact?.id).toBe("b1");
  });

  test("rejects a bridge without search", async () => {
    const runtime = importRuntime(mockBridge({ id: "x", title: "x" }), makeLib(), listTracker([]));
    await expect(runtime.resolveTrackerImport("anilist", "test", [{ externalId: 1, title: "x" }])).rejects.toThrow(/does not support search/);
  });
});

describe("importTrackerEntries", () => {
  const CH = [ch("c1", 1), ch("c2", 2), ch("c3", 3), ch("c4", 4), ch("c5", 5)];
  const CATALOG = [
    { id: "s1", title: "Berserk", author: "Miura", thumbnailUrl: "http://x/s1.jpg", externalIds: { mal: 2 } },
    { id: "s2", title: "Other" },
  ];
  const item = (over: Partial<TrackerImportItem> = {}): TrackerImportItem => ({
    externalId: 1, title: "Berserk (tracker title)", status: "reading", chaptersRead: 3, totalChapters: 100, bridgeId: "test", seriesId: "s1", ...over,
  });

  test("case A — new series: collected with the source's details, filed, linked, recorded, seeded up to the tracker's progress", async () => {
    const lib = makeLib();
    const shelf = await lib.createCollection("Shelf");
    const pushes: PushCall[] = [];
    const runtime = importRuntime(catalogBridge(CATALOG, { s1: CH }), lib, listTracker([], pushes));

    const res = await runtime.importTrackerEntries("anilist", [item()], { collectionIds: [shelf.id], seedProgress: true });
    expect(res).toEqual({ imported: 1, linked: 1, seeded: 3, pushed: 0, failed: [] });

    const series = await lib.getSeries("test:s1");
    expect(series).toMatchObject({ seriesTitle: "Berserk", author: "Miura", thumbnailUrl: "http://x/s1.jpg", collectionIds: [shelf.id] });
    expect((await lib.getCachedDetail("test:s1"))?.info.author).toBe("Miura");
    expect((await lib.getCachedChapters("test:s1"))?.chapters.length).toBe(5);
    expect(await readIds(lib, "test:s1")).toEqual(new Set(["c1", "c2", "c3"]));
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ externalId: 1, status: "reading", chaptersRead: 3, totalChapters: 100 });
    // Seeding matched the tracker, so there was nothing to push.
    expect(pushes).toEqual([]);
  });

  test("case A with the seed off: nothing marked, the link still carries the tracker's watermark", async () => {
    const lib = makeLib();
    const runtime = importRuntime(catalogBridge(CATALOG, { s1: CH }), lib, listTracker([]));
    const res = await runtime.importTrackerEntries("anilist", [item()], { seedProgress: false });
    expect(res).toMatchObject({ imported: 1, linked: 1, seeded: 0, pushed: 0 });
    expect(await readIds(lib, "test:s1")).toEqual(new Set());
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ chaptersRead: 3, status: "reading" });
  });

  test("case A falls back to the tracker's title when the source's details are unreachable", async () => {
    const lib = makeLib();
    const bridge = catalogBridge(CATALOG, { s1: CH });
    const noDetails: Bridge = { ...bridge, async getSeriesDetails() { throw new Error("offline"); } };
    const runtime = importRuntime(noDetails, lib, listTracker([]));
    const res = await runtime.importTrackerEntries("anilist", [item({ thumbnailUrl: "http://t/1.jpg" })], { seedProgress: true });
    expect(res).toMatchObject({ imported: 1, seeded: 3, failed: [] });
    expect(await lib.getSeries("test:s1")).toMatchObject({ seriesTitle: "Berserk (tracker title)", thumbnailUrl: "http://t/1.jpg" });
  });

  test("case A auto-links OTHER trackers named in the source's externalIds", async () => {
    const lib = makeLib();
    const mal = mockTracker("mal", { capabilities: ["status-sync"] });
    const runtime = new ComicalRuntime({
      bridges: mockBridgeProvider(catalogBridge(CATALOG, { s1: CH })),
      library: lib,
      trackers: mockTrackerProvider([listTracker([]), mal]),
    });
    await runtime.importTrackerEntries("anilist", [item()], { seedProgress: true });
    expect((await lib.getTrackerLink("test:s1", "mal"))?.externalId).toBe(2);
  });

  test("case B — in library and ahead: linked, local chapters untouched, progress pushed to the tracker", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "Berserk" });
    for (const c of CH) await lib.markRead("test:s1", c.id, true, c.name, c.number);
    const pushes: PushCall[] = [];
    const runtime = importRuntime(catalogBridge(CATALOG, { s1: CH }), lib, listTracker([], pushes));

    const res = await runtime.importTrackerEntries("anilist", [item({ chaptersRead: 3 })], { seedProgress: true });
    expect(res).toEqual({ imported: 0, linked: 1, seeded: 0, pushed: 1, failed: [] });
    expect(pushes).toEqual([{ externalId: 1, chaptersRead: 5 }]);
    expect(await readIds(lib, "test:s1")).toEqual(new Set(["c1", "c2", "c3", "c4", "c5"]));
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ chaptersRead: 5, status: "reading", totalChapters: 100 });
  });

  test("case B — in library and behind: linked and recorded, nothing marked, nothing pushed — even with the seed on", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "Berserk" });
    await lib.markRead("test:s1", "c1", true, "Ch 1", 1);
    const pushes: PushCall[] = [];
    const runtime = importRuntime(catalogBridge(CATALOG, { s1: CH }), lib, listTracker([], pushes));

    const res = await runtime.importTrackerEntries("anilist", [item({ chaptersRead: 3 })], { seedProgress: true });
    expect(res).toEqual({ imported: 0, linked: 1, seeded: 0, pushed: 0, failed: [] });
    expect(pushes).toEqual([]);
    expect(await readIds(lib, "test:s1")).toEqual(new Set(["c1"]));
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ chaptersRead: 3, status: "reading" });
  });

  test("case B — a 'planning' entry with local progress is pushed into 'reading'", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "Berserk" });
    await lib.markRead("test:s1", "c2", true, "Ch 2", 2);
    const pushes: PushCall[] = [];
    const runtime = importRuntime(catalogBridge(CATALOG, { s1: CH }), lib, listTracker([], pushes));

    const res = await runtime.importTrackerEntries("anilist", [item({ status: "planning", chaptersRead: undefined })], { seedProgress: true });
    expect(res.pushed).toBe(1);
    expect(pushes).toEqual([{ externalId: 1, chaptersRead: 2, status: "reading", startedAt: TODAY }]);
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ chaptersRead: 2, status: "reading" });
  });

  test("a 'completed' entry seeds a new series fully and stays completed", async () => {
    const lib = makeLib();
    const pushes: PushCall[] = [];
    const runtime = importRuntime(catalogBridge(CATALOG, { s1: CH }), lib, listTracker([], pushes));
    const res = await runtime.importTrackerEntries("anilist", [item({ status: "completed", chaptersRead: 5, totalChapters: 5 })], { seedProgress: true });
    expect(res).toMatchObject({ imported: 1, seeded: 5, pushed: 0 });
    expect(pushes).toEqual([]);
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ status: "completed", chaptersRead: 5, totalChapters: 5 });
  });

  test("re-importing is idempotent: the series stays, the link stays, nothing is seeded or pushed twice", async () => {
    const lib = makeLib();
    const pushes: PushCall[] = [];
    const runtime = importRuntime(catalogBridge(CATALOG, { s1: CH }), lib, listTracker([], pushes));
    await runtime.importTrackerEntries("anilist", [item()], { seedProgress: true });
    const again = await runtime.importTrackerEntries("anilist", [item()], { seedProgress: true });
    expect(again).toEqual({ imported: 0, linked: 0, seeded: 0, pushed: 0, failed: [] });
    expect(pushes).toEqual([]);
    expect(await readIds(lib, "test:s1")).toEqual(new Set(["c1", "c2", "c3"]));
    expect((await lib.getLibrary()).length).toBe(1);
    // And the preview now classifies it as linked.
    const preview = await importRuntime(catalogBridge(CATALOG), lib, listTracker([{ externalId: 1, title: "Berserk", status: "reading" }])).previewTrackerImport("anilist");
    expect(preview.items[0]!.match).toBe("linked");
  });

  test("one failing item doesn't stop the batch", async () => {
    const lib = makeLib();
    const bridge = catalogBridge(CATALOG, { s1: CH });
    const provider: BridgeProvider = {
      get: async (id) => { if (id === "gone") throw new Error("bridge not installed"); return bridge; },
    };
    const runtime = new ComicalRuntime({ bridges: provider, library: lib, trackers: mockTrackerProvider([listTracker([])]) });
    const res = await runtime.importTrackerEntries("anilist", [
      item({ externalId: 9, bridgeId: "gone", seriesId: "zz" }),
      item(),
    ], { seedProgress: true });
    expect(res).toMatchObject({ imported: 1, linked: 1, seeded: 3 });
    expect(res.failed).toEqual([{ externalId: 9, bridgeId: "gone", seriesId: "zz", error: "bridge not installed" }]);
    expect(await lib.getSeries("test:s1")).toBeDefined();
  });

  test("a list-only tracker (no status-sync) links and records but never pushes", async () => {
    const lib = makeLib();
    await lib.collectSeries({ bridgeId: "test", seriesId: "s1" }, { seriesTitle: "Berserk" });
    for (const c of CH) await lib.markRead("test:s1", c.id, true, c.name, c.number);
    const tracker = mockTracker("anilist", { capabilities: ["library-sync"], libraryEntries: [] });
    const runtime = importRuntime(catalogBridge(CATALOG, { s1: CH }), lib, tracker);
    const res = await runtime.importTrackerEntries("anilist", [item({ chaptersRead: 3 })], { seedProgress: true });
    expect(res).toMatchObject({ linked: 1, pushed: 0 });
    expect(await lib.getTrackerLink("test:s1", "anilist")).toMatchObject({ chaptersRead: 3, status: "reading" });
  });
});
