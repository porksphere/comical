/**
 * Page image processing in core: checking a layout's bounds, the orchestration the image route
 * runs around a bridge's `processPageImage`, and how the loader and image router treat
 * `Page.process` / `images.process`.
 */
import { describe, expect, test } from "bun:test";
import { bridgeImagePath, parseBridgeImagePath } from "@comical/contract";
import type { BridgeImages, HostCapabilities, PageImageLayout, PageImageRequest } from "@comical/contract";
import { BridgeContractError, checkPageImageLayout, loadBridge, processPageImage } from "../src/index.ts";

describe("checkPageImageLayout", () => {
  const op = (src: number[], dst: number[]) => ({
    op: "copy" as const,
    src: { x: src[0]!, y: src[1]!, w: src[2]!, h: src[3]! },
    dst: { x: dst[0]!, y: dst[1]!, w: dst[2]!, h: dst[3]! },
  });
  test("inside both images passes; touching the edge is inside", () => {
    expect(() => checkPageImageLayout({ width: 10, height: 10, ops: [op([5, 5, 5, 5], [0, 0, 10, 10])] }, 10, 10)).not.toThrow();
  });
  test("reading or drawing outside throws", () => {
    expect(() => checkPageImageLayout({ width: 10, height: 10, ops: [op([6, 0, 5, 5], [0, 0, 5, 5])] }, 10, 10)).toThrow(BridgeContractError);
    expect(() => checkPageImageLayout({ width: 10, height: 10, ops: [op([0, 0, 5, 5], [0, 6, 5, 5])] }, 10, 10)).toThrow(BridgeContractError);
  });
});

describe("processPageImage", () => {
  const png = (w: number, h: number) =>
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, w, 0, 0, 0, h, 8, 6, 0, 0, 0]);
  const PNG = png(40, 20);
  const LAYOUT: PageImageLayout = { width: 40, height: 20, ops: [] };
  const base = { url: "https://x/1", headers: { "X-Seed": "9" }, context: { k: "v" } };
  const asked = { url: "https://x/1", headers: { "x-seed": "9" }, context: { k: "v" } };

  test("without bytes: asked with the image's size and response, and the image is served as it came", async () => {
    const seen: PageImageRequest[] = [];
    const out = await processPageImage({
      ...base,
      info: { id: "b", images: { hosts: ["x"], process: {} } },
      bridge: { processPageImage: async (req) => (seen.push(req), { layout: LAYOUT }) },
      bytes: PNG,
    });
    expect(out).toEqual({ bytes: PNG, layout: LAYOUT, format: "png" });
    expect(out.bytes).toBe(PNG);
    expect(seen).toEqual([{ ...asked, width: 40, height: 20 }]);
  });

  test("with bytes: the bridge's bytes are served, and its layout is checked against them", async () => {
    const packed = PNG.map((b) => b ^ 0x5a);
    const seen: PageImageRequest[] = [];
    const out = await processPageImage({
      ...base,
      info: { id: "b", images: { hosts: ["x"], process: { bytes: true } } },
      bridge: {
        processPageImage: async (req) => {
          seen.push({ ...req, bytes: req.bytes!.slice() });
          return { bytes: req.bytes!.map((b) => b ^ 0x5a), layout: LAYOUT };
        },
      },
      bytes: packed,
    });
    expect(out).toEqual({ bytes: PNG, layout: LAYOUT, format: "png" });
    // Nothing to measure before the bridge has worked on it, so no size is sent.
    expect(seen).toEqual([{ ...asked, bytes: packed }]);
  });

  test("the bridge works on a copy: writing to what it was handed changes nothing", async () => {
    const out = await processPageImage({
      ...base,
      info: { id: "b", images: { hosts: ["x"], process: { bytes: true } } },
      bridge: { processPageImage: async (req) => (req.bytes!.fill(0), null) },
      bytes: PNG,
    });
    expect(out).toEqual({ bytes: png(40, 20), format: "png" });
  });

  test("bytes that are no image are served without a format; laying them out is an error", async () => {
    const info = { id: "b", images: { hosts: ["x"], process: { bytes: true } } };
    const junk = new Uint8Array(40).fill(7);
    expect(await processPageImage({ ...base, info, bridge: { processPageImage: async () => ({ bytes: junk }) }, bytes: PNG })).toEqual({ bytes: junk });
    await expect(
      processPageImage({ ...base, info, bridge: { processPageImage: async () => ({ bytes: junk, layout: LAYOUT }) }, bytes: PNG }),
    ).rejects.toThrow(/no readable size/);
  });

  test("a layout is checked against the image that is served", async () => {
    const info = { id: "b", images: { hosts: ["x"], process: { bytes: true } } };
    const reads = (w: number, h: number): PageImageLayout => ({
      width: w,
      height: h,
      ops: [{ op: "copy", src: { x: 0, y: 0, w, h }, dst: { x: 0, y: 0, w, h } }],
    });
    // The fetched image is 40×20; the bridge serves an 80×60 one and lays that out.
    const out = await processPageImage({ ...base, info, bridge: { processPageImage: async () => ({ bytes: png(80, 60), layout: reads(80, 60) }) }, bytes: PNG });
    expect(out.layout).toEqual(reads(80, 60));
    await expect(
      processPageImage({ ...base, info, bridge: { processPageImage: async () => ({ layout: reads(80, 60) }) }, bytes: PNG }),
    ).rejects.toThrow(BridgeContractError);
  });

  test("bytes from a bridge that declared none are refused", async () => {
    await expect(
      processPageImage({
        ...base,
        info: { id: "b", images: { hosts: ["x"], process: {} } },
        bridge: { processPageImage: async () => ({ bytes: PNG }) },
        bytes: PNG,
      }),
    ).rejects.toThrow(/without declaring images.process.bytes/);
  });

  test("null, or an empty answer, serves the image as it came", async () => {
    const info = { id: "b", images: { hosts: ["x"], process: { bytes: true } } };
    expect(await processPageImage({ ...base, info, bridge: { processPageImage: async () => null }, bytes: PNG })).toEqual({ bytes: PNG, format: "png" });
    expect(await processPageImage({ ...base, info, bridge: { processPageImage: async () => ({}) }, bytes: PNG })).toEqual({ bytes: PNG, format: "png" });
  });

  test("a bridge that declares no processing is never asked", async () => {
    let calls = 0;
    const out = await processPageImage({
      ...base,
      info: { id: "b", images: { hosts: ["x"] } },
      bridge: { processPageImage: async () => (calls++, { layout: LAYOUT }) },
      bytes: PNG,
    });
    expect(out).toEqual({ bytes: PNG, format: "png" });
    expect(calls).toBe(0);
  });
});

const IMAGES: BridgeImages = { hosts: ["cdn.example.test"], process: {} };
const host = (): HostCapabilities => ({
  network: { request: async () => ({ url: "", status: 200, statusText: "OK", headers: {}, body: "" }) },
  storage: {
    get: async () => undefined,
    set: async () => {},
    delete: async () => {},
    keys: async () => [],
    secure: { get: async () => undefined, set: async () => {}, delete: async () => {}, keys: async () => [] },
  },
  log: { debug() {}, info() {}, warn() {}, error() {} },
  settings: {},
});
const bundle = (images: BridgeImages | undefined, methods: string) => `module.exports = { default: () => ({
  info: ${JSON.stringify({ id: "proc", name: "Proc", version: "0.0.0", contractVersion: "2.2.0", languages: ["en"], nsfw: false, capabilities: [], ...(images ? { images } : {}) })},
  getSeriesDetails: async (id) => ({ id, title: id }),
  getChapters: async () => [],
  getChapterPages: async () => [
    { index: 0, imageUrl: "https://cdn.example.test/0.webp", process: { context: { n: "0" } } },
    { index: 1, imageUrl: "https://cdn.example.test/1.webp" },
  ],
  ${methods}
}) };`;
const METHOD = `processPageImage: async (req) => ({ layout: { width: req.width, height: req.height, ops: [] } }),`;

describe("loader and image router", () => {
  test("a declaration without the method is refused at load", async () => {
    await expect(loadBridge({ code: bundle(IMAGES, ""), capabilities: host() })).rejects.toThrow(/images.process but no processPageImage/);
  });

  test("a bridge that targets the hook's contract loads here, and a runtime from before it refuses it", async () => {
    const code = bundle(IMAGES, METHOD);
    expect((await loadBridge({ code, capabilities: host() })).info.contractVersion).toBe("2.2.0");
    await expect(loadBridge({ code, capabilities: host(), runtimeContractVersion: "2.1.0" })).rejects.toThrow(
      /targets contract 2\.2\.0, incompatible with runtime 2\.1\.0/,
    );
  });

  test("marked pages always take the image route, with their context; others stay direct", async () => {
    const b = await loadBridge({ code: bundle(IMAGES, METHOD), capabilities: host() });
    const pages = await b.getChapterPages!("s", "c");
    expect(pages[0]!.imageUrl).toBe(bridgeImagePath("proc", "https://cdn.example.test/0.webp", { context: { n: "0" } }));
    expect(parseBridgeImagePath(pages[0]!.imageUrl)?.process).toEqual({ context: { n: "0" } });
    expect(pages[0]!.process).toEqual({ context: { n: "0" } });
    expect(pages[1]!.imageUrl).toBe("https://cdn.example.test/1.webp");
  });

  test("the hook is wrapped: its request and its answer are validated", async () => {
    const b = await loadBridge({
      code: bundle(IMAGES, `processPageImage: async () => ({ layout: { width: 10, height: 10, ops: [{ op: "spin" }] } }),`),
      capabilities: host(),
    });
    await expect(b.processPageImage!({ url: "u", headers: {}, context: {}, width: 10, height: 10 })).rejects.toThrow();
    await expect(b.processPageImage!({ url: "u", headers: {}, context: {}, width: 0, height: 10 } as never)).rejects.toThrow();
  });

  test("bytes pass into the bridge's realm and back out of it", async () => {
    const b = await loadBridge({
      code: bundle(
        { hosts: ["cdn.example.test"], process: { bytes: true } },
        `processPageImage: async (req) => ({ bytes: new Uint8Array(req.bytes).reverse() }),`,
      ),
      capabilities: host(),
    });
    const answer = await b.processPageImage!({ url: "u", headers: {}, context: {}, bytes: Uint8Array.from([1, 2, 3]) });
    expect([...answer!.bytes!]).toEqual([3, 2, 1]);
    const out = await processPageImage({ info: b.info, bridge: b, url: "u", bytes: Uint8Array.from([1, 2, 3]), headers: {}, context: {} });
    expect(out.bytes).toBeInstanceOf(Uint8Array);
    expect(out).toEqual({ bytes: Uint8Array.from([3, 2, 1]) });
  });

  test("an answer whose bytes are not bytes is the bridge's error", async () => {
    const b = await loadBridge({
      code: bundle({ hosts: ["cdn.example.test"], process: { bytes: true } }, `processPageImage: async () => ({ bytes: "AQID" }),`),
      capabilities: host(),
    });
    await expect(b.processPageImage!({ url: "u", headers: {}, context: {} })).rejects.toThrow();
  });

  test("an undeclared hook is never exposed, and an undeclared mark is dropped", async () => {
    const b = await loadBridge({ code: bundle({ hosts: ["cdn.example.test"] }, METHOD), capabilities: host() });
    expect(b.processPageImage).toBeUndefined();
    const pages = await b.getChapterPages!("s", "c");
    expect(pages[0]!.process).toBeUndefined();
    expect(pages[0]!.imageUrl).toBe("https://cdn.example.test/0.webp");
    const bare = await loadBridge({ code: bundle(undefined, ""), capabilities: host() });
    expect((await bare.getChapterPages!("s", "c"))[0]!.process).toBeUndefined();
  });
});
