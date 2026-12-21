/** `defineBridge`: the factory it returns builds the same bridge, with page image bytes of this realm. */
import { describe, expect, test } from "bun:test";
import vm from "node:vm";
import type { Bridge, HostCapabilities, PageImageRequest } from "@comical/contract";
import { defineBridge } from "../src/index.ts";

const host = {} as HostCapabilities;
const req = { url: "u", headers: {}, context: {} };

describe("defineBridge", () => {
  test("a bridge without the hook comes back as it was built", () => {
    const bridge = { info: { id: "b" } } as unknown as Bridge;
    expect(defineBridge(() => bridge)(host)).toBe(bridge);
    expect(bridge.processPageImage).toBeUndefined();
  });

  test("bytes from another realm arrive as this realm's Uint8Array, over the same memory", async () => {
    const foreign = vm.runInNewContext("new Uint8Array([1, 2, 3, 4]).subarray(1)") as Uint8Array;
    expect(foreign instanceof Uint8Array).toBe(false);
    let seen: PageImageRequest | undefined;
    class B {
      tag = "mine";
      async processPageImage(r: PageImageRequest) {
        seen = r;
        r.bytes![0] = 9;
        return { bytes: r.bytes!, layout: { width: 1, height: 1, ops: [] } };
      }
    }
    const bridge = defineBridge(() => new B() as unknown as Bridge)(host);
    const out = await bridge.processPageImage!({ ...req, width: 2, height: 2, bytes: foreign });
    expect(seen!.bytes).toBeInstanceOf(Uint8Array);
    expect([...seen!.bytes!]).toEqual([9, 3, 4]);
    expect(foreign[0]).toBe(9);
    expect(seen).toMatchObject({ url: "u", width: 2, height: 2 });
    expect(out!.bytes).toBe(seen!.bytes);
  });

  test("the hook keeps its bridge as `this`, and a call without bytes passes through", async () => {
    class B {
      tag = "mine";
      async processPageImage(r: PageImageRequest) {
        return { layout: { width: this.tag.length, height: r.width!, ops: [] } };
      }
    }
    const bridge = defineBridge(() => new B() as unknown as Bridge)(host);
    expect(await bridge.processPageImage!({ ...req, width: 7, height: 7 })).toEqual({ layout: { width: 4, height: 7, ops: [] } });
  });
});
