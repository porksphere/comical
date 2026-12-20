/**
 * `GET /bridges/:id/image` for a page marked `Page.process`: the route fetches the image, asks the
 * bridge's `processPageImage`, and serves the image, or the bytes the bridge answered with, with
 * the layout in `PAGE_LAYOUT_HEADER` — never a redirect, since the bytes must pass through.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bridgeImagePath,
  decodePageLayout,
  PAGE_LAYOUT_HEADER,
  type BridgeImages,
  type PageImageLayout,
  type PageImageRequest,
  type PageImageResult,
} from "@comical/contract";
import type { BridgeManager } from "../src/bridge-manager.ts";
import { createRouter } from "../src/router.ts";

/** The first bytes of a 40 × 20 PNG — enough for its size to be read. */
const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
  0, 0, 0, 40, 0, 0, 0, 20, 8, 6, 0, 0, 0, 0, 0, 0, 0,
]);
const PACK = 0x5a;
const PACKED = PNG.map((b) => b ^ PACK);

const SWAP: PageImageLayout = {
  width: 40,
  height: 20,
  ops: [
    { op: "copy", src: { x: 20, y: 0, w: 20, h: 20 }, dst: { x: 0, y: 0, w: 20, h: 20 } },
    { op: "copy", src: { x: 0, y: 0, w: 20, h: 20 }, dst: { x: 20, y: 0, w: 20, h: 20 } },
  ],
};

let cdn: ReturnType<typeof Bun.serve>;
let origin: string;

beforeAll(() => {
  cdn = Bun.serve({
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/plain.png") return new Response(PNG, { headers: { "Content-Type": "image/png" } });
      if (path === "/packed.bin") {
        return new Response(PACKED, { headers: { "Content-Type": "application/octet-stream", "X-Pack": String(PACK) } });
      }
      return new Response("gone", { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${cdn.port}`;
});
afterAll(() => cdn.stop(true));

type Hook = (req: PageImageRequest) => Promise<PageImageResult | null>;

function serve(images: BridgeImages, hook: Hook) {
  const calls: PageImageRequest[] = [];
  const spy = { processPageImage: (req: PageImageRequest) => (calls.push(req), hook(req)) };
  const mgr = {
    list: async () => [
      {
        info: { id: "img", name: "Img", version: "1.0.0", contractVersion: "2.1.0", languages: ["en"], nsfw: false, capabilities: [], images },
        settings: [], configured: true, missingRequired: [], source: "registry" as const,
      },
    ],
    get: async () => spy,
    missingRequired: async () => [],
    storedSettings: async () => ({}),
  } as unknown as BridgeManager;
  const srv = Bun.serve({ port: 0, fetch: createRouter(mgr).fetch });
  return {
    get: (url: string, context?: Record<string, string>) =>
      fetch(`http://localhost:${srv.port}${bridgeImagePath("img", url, context ? { context } : undefined)}`, { redirect: "manual" }),
    calls,
    stop: () => srv.stop(true),
  };
}

/** A bridge that works on the bytes itself, with a value the response carried. */
const unpack = (req: PageImageRequest) => {
  const pack = Number(req.headers["x-pack"]);
  return req.bytes!.map((b) => b ^ pack);
};

describe("processed page images", () => {
  test("hands the bridge the bytes and serves the ones it answers with, laid out", async () => {
    const s = serve({ hosts: ["127.0.0.1"], process: { bytes: true } }, async (req) => ({ bytes: unpack(req), layout: SWAP }));
    try {
      const res = await s.get(`${origin}/packed.bin`, { chapter: "7" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
      expect(decodePageLayout(res.headers.get(PAGE_LAYOUT_HEADER))).toEqual(SWAP);
      expect(s.calls).toHaveLength(1);
      // The bridge sees the response's headers (lowercased), its context and the image as fetched.
      expect(s.calls[0]).toMatchObject({ url: `${origin}/packed.bin`, context: { chapter: "7" }, headers: { "x-pack": "90" }, bytes: PACKED });
      expect(s.calls[0]!.width).toBeUndefined();
    } finally {
      s.stop();
    }
  });

  test("without bytes declared, the bridge gets the size and no bytes", async () => {
    const s = serve({ hosts: ["127.0.0.1"], process: {} }, async () => ({ layout: SWAP }));
    try {
      const res = await s.get(`${origin}/plain.png`, {});
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
      expect(decodePageLayout(res.headers.get(PAGE_LAYOUT_HEADER))).toEqual(SWAP);
      expect(s.calls[0]).toMatchObject({ width: 40, height: 20 });
      expect(s.calls[0]!.bytes).toBeUndefined();
    } finally {
      s.stop();
    }
  });

  test("a page shown as it came gets no layout header", async () => {
    const s = serve({ hosts: ["127.0.0.1"], process: {} }, async () => null);
    try {
      const res = await s.get(`${origin}/plain.png`, {});
      expect(res.status).toBe(200);
      expect(res.headers.get(PAGE_LAYOUT_HEADER)).toBeNull();
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    } finally {
      s.stop();
    }
  });

  test("bytes from a bridge that declared none are refused, not served", async () => {
    const s = serve({ hosts: ["127.0.0.1"], process: {} }, async () => ({ bytes: PNG }));
    try {
      expect((await s.get(`${origin}/plain.png`, {})).status).toBeGreaterThanOrEqual(500);
    } finally {
      s.stop();
    }
  });

  test("a layout reaching outside the image is refused, not served", async () => {
    const s = serve({ hosts: ["127.0.0.1"], process: {} }, async () => ({
      layout: { ...SWAP, ops: [{ op: "copy", src: { x: 30, y: 0, w: 20, h: 20 }, dst: { x: 0, y: 0, w: 20, h: 20 } }] },
    }));
    try {
      const res = await s.get(`${origin}/plain.png`, {});
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.headers.get(PAGE_LAYOUT_HEADER)).toBeNull();
    } finally {
      s.stop();
    }
  });

  test("an image whose size can't be read can't be laid out", async () => {
    const s = serve({ hosts: ["127.0.0.1"], process: {} }, async () => ({ layout: SWAP }));
    try {
      expect((await s.get(`${origin}/packed.bin`, {})).status).toBeGreaterThanOrEqual(500);
      expect(s.calls[0]!.width).toBeUndefined();
    } finally {
      s.stop();
    }
  });

  test("an upstream failure passes through without asking the bridge", async () => {
    const s = serve({ hosts: ["127.0.0.1"], process: {} }, async () => ({ layout: SWAP }));
    try {
      expect((await s.get(`${origin}/missing.png`, {})).status).toBe(404);
      expect(s.calls).toEqual([]);
    } finally {
      s.stop();
    }
  });

  test("without the process mark, or from a bridge that declares no processing, it is an ordinary image", async () => {
    const declared = serve({ hosts: ["127.0.0.1"], process: {} }, async () => ({ layout: SWAP }));
    const undeclared = serve({ hosts: ["127.0.0.1"] }, async () => ({ layout: SWAP }));
    try {
      expect((await declared.get(`${origin}/plain.png`)).status).toBe(302);
      expect((await undeclared.get(`${origin}/plain.png`, {})).status).toBe(302);
      expect([...declared.calls, ...undeclared.calls]).toEqual([]);
    } finally {
      declared.stop();
      undeclared.stop();
    }
  });
});
