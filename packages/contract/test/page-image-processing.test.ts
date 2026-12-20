/**
 * The page-image processing shapes: the hook's request and result, layouts, the `images.process`
 * declaration, the JSON form of the call, and the image route's `process` parameter.
 */
import { describe, expect, test } from "bun:test";
import {
  MAX_PAGE_IMAGE_OPS,
  bridgeImagePath,
  bridgeImagesSchema,
  decodePageLayout,
  encodePageLayout,
  pageImageFromWire,
  pageImageLayoutSchema,
  pageImageRequestSchema,
  pageImageResultSchema,
  pageImageToWire,
  parseBridgeImagePath,
} from "../src/index.ts";

describe("pageImageLayoutSchema", () => {
  const copy = { op: "copy", src: { x: 0, y: 0, w: 10, h: 10 }, dst: { x: 10, y: 0, w: 10, h: 10 } };
  test("a size and copy operations", () => {
    expect(pageImageLayoutSchema.safeParse({ width: 20, height: 10, ops: [copy] }).success).toBe(true);
    expect(pageImageLayoutSchema.safeParse({ width: 20, height: 10, ops: [] }).success).toBe(true);
  });
  test("rejects unknown operations, fractional or empty rects, oversized outputs and op lists", () => {
    for (const bad of [
      { width: 20, height: 10, ops: [{ ...copy, op: "rotate" }] },
      { width: 20, height: 10, ops: [{ ...copy, src: { x: 0.5, y: 0, w: 10, h: 10 } }] },
      { width: 20, height: 10, ops: [{ ...copy, dst: { x: 0, y: 0, w: 0, h: 10 } }] },
      { width: 40_000, height: 10, ops: [] },
      { width: 20, height: 10, ops: Array.from({ length: MAX_PAGE_IMAGE_OPS + 1 }, () => copy) },
    ]) {
      expect(pageImageLayoutSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("images.process", () => {
  test("declares the hook, with or without bytes", () => {
    expect(bridgeImagesSchema.parse({ hosts: ["cdn.example"], process: {} }).process).toEqual({});
    expect(bridgeImagesSchema.parse({ hosts: ["cdn.example"], process: { bytes: true } }).process).toEqual({ bytes: true });
    expect(bridgeImagesSchema.parse({ hosts: ["cdn.example"] }).process).toBeUndefined();
    expect(bridgeImagesSchema.safeParse({ hosts: ["cdn.example"], process: { bytes: "yes" } }).success).toBe(false);
  });
});

describe("processPageImage request and result", () => {
  const req = { url: "https://cdn.example/1.webp", headers: {}, context: {} };
  test("a request with or without a size and bytes", () => {
    expect(pageImageRequestSchema.safeParse(req).success).toBe(true);
    const bytes = Uint8Array.from([1, 2, 3]);
    expect(pageImageRequestSchema.parse({ ...req, width: 10, height: 20, bytes }).bytes).toBe(bytes);
    expect(pageImageRequestSchema.safeParse({ ...req, width: 0, height: 20 }).success).toBe(false);
  });
  test("bytes are a Uint8Array and nothing like one", () => {
    for (const bad of ["AQID", [1, 2, 3], new ArrayBuffer(3), new Uint16Array(3), { length: 3 }]) {
      expect(pageImageResultSchema.safeParse({ bytes: bad }).success).toBe(false);
    }
    expect(pageImageResultSchema.safeParse({ bytes: new Uint8Array(3) }).success).toBe(true);
  });
  test("a result is bytes, a layout, both or neither", () => {
    const layout = { width: 10, height: 10, ops: [] };
    expect(pageImageResultSchema.safeParse({}).success).toBe(true);
    expect(pageImageResultSchema.safeParse({ layout }).success).toBe(true);
    expect(pageImageResultSchema.safeParse({ bytes: new Uint8Array(1), layout }).success).toBe(true);
    expect(pageImageResultSchema.safeParse({ layout: { ...layout, width: 0 } }).success).toBe(false);
  });
});

describe("the call as JSON", () => {
  test("bytes cross as base64 and come back the same", () => {
    const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 31) & 255);
    const req = { url: "u", headers: { a: "b" }, context: {}, width: 4, height: 5, bytes };
    const text = JSON.stringify([pageImageToWire(req)]);
    expect(text).not.toContain('"0":');
    const back = pageImageFromWire<typeof req>((JSON.parse(text) as unknown[])[0]);
    expect(back).toEqual(req);
    expect(pageImageRequestSchema.safeParse(back).success).toBe(true);
  });
  test("nothing to carry passes through untouched", () => {
    const layoutOnly = { layout: { width: 1, height: 1, ops: [] } };
    expect(pageImageToWire(layoutOnly)).toBe(layoutOnly);
    expect(pageImageToWire(null)).toBeNull();
    expect(pageImageFromWire(null)).toBeNull();
    expect(pageImageFromWire<typeof layoutOnly>(layoutOnly)).toBe(layoutOnly);
  });
});

describe("image route process parameter", () => {
  test("round-trips a page's context", () => {
    const path = bridgeImagePath("b", "https://cdn.example/1.webp", { context: { k: "v&w" } });
    expect(parseBridgeImagePath(path)).toEqual({ bridgeId: "b", url: "https://cdn.example/1.webp", process: { context: { k: "v&w" } } });
  });
  test("no context is an empty one; no mark is no processing", () => {
    expect(parseBridgeImagePath(bridgeImagePath("b", "https://x/1", {}))?.process).toEqual({ context: {} });
    expect(parseBridgeImagePath(bridgeImagePath("b", "https://x/1"))?.process).toBeUndefined();
  });
  test("a malformed parameter is ignored, the path still parses", () => {
    expect(parseBridgeImagePath("/bridges/b/image?url=https%3A%2F%2Fx%2F1&process=%7Bnope")).toEqual({ bridgeId: "b", url: "https://x/1" });
  });
});

describe("layout header", () => {
  const layout = {
    width: 20,
    height: 10,
    ops: [
      { op: "copy" as const, src: { x: 10, y: 0, w: 10, h: 10 }, dst: { x: 0, y: 0, w: 10, h: 10 } },
      { op: "copy" as const, src: { x: 0, y: 0, w: 10, h: 10 }, dst: { x: 10, y: 0, w: 10, h: 10 } },
    ],
  };
  test("round-trips", () => {
    expect(encodePageLayout(layout)).toBe("20,10;c:10,0,10,10,0,0,10,10;c:0,0,10,10,10,0,10,10");
    expect(decodePageLayout(encodePageLayout(layout))).toEqual(layout);
    expect(decodePageLayout(encodePageLayout({ width: 5, height: 5, ops: [] }))).toEqual({ width: 5, height: 5, ops: [] });
  });
  test("a maximal layout stays well under a 16 KB header budget", () => {
    const big = { width: 32_000, height: 32_000, ops: Array.from({ length: MAX_PAGE_IMAGE_OPS }, () => ({ op: "copy" as const, src: { x: 31_000, y: 31_000, w: 999, h: 999 }, dst: { x: 31_000, y: 31_000, w: 999, h: 999 } })) };
    expect(encodePageLayout(big).length).toBeLessThan(12_000);
  });
  test("malformed or unknown operations decode to nothing", () => {
    for (const bad of [null, "", "20", "20,10;x:1,2,3,4,5,6,7,8", "20,10;c:1,2,3", "20,10;c:-1,0,1,1,0,0,1,1", "0,10"]) {
      expect(decodePageLayout(bad)).toBeUndefined();
    }
  });
});
