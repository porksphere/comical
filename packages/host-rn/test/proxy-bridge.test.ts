import { describe, expect, test } from "bun:test";

import type { BridgeInfo } from "@comical/contract";

import { buildProxyBridge } from "../src/proxy-bridge.ts";
import type { NativeBridgeRuntime } from "../src/types.ts";

const INFO = {
  id: "t",
  name: "T",
  version: "1.0.0",
  contractVersion: "2.0.0",
  languages: ["en"],
  nsfw: false,
  capabilities: ["favorites"],
} as unknown as BridgeInfo;

/** Native runtime whose `callBridge` always returns `raw` — lets us exercise the marshaller's
 *  handling of a method result verbatim, including the string forms a void return takes. */
function nativeReturning(raw: string): NativeBridgeRuntime {
  return {
    initBridge: async () => JSON.stringify({ info: INFO, methods: [] }),
    callBridge: async () => raw,
    disposeBridge: () => {},
  };
}

function call(raw: string, method = "addFavorite"): Promise<unknown> {
  const bridge = buildProxyBridge("t", INFO, [], [method], nativeReturning(raw));
  return (bridge as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!("series-1");
}

describe("buildProxyBridge result marshalling", () => {
  // Post-fix, `comical_call` serializes a void return as the valid JSON "null" (see host-native
  // runtime.ts), which round-trips below. The bare string "undefined" is only defensively tolerated
  // for an older native harness that mis-serialized void — without it the marshaller fed "undefined"
  // to JSON.parse and threw `Unexpected character 'u'`, surfacing as a favorite toggle that reverted
  // on-device while browsing (real JSON) worked.
  test('a bare "undefined" (stale harness void) resolves to undefined, not a JSON.parse crash', async () => {
    await expect(call("undefined")).resolves.toBeUndefined();
  });

  test("an empty result resolves to undefined", async () => {
    await expect(call("")).resolves.toBeUndefined();
  });

  // A real null return (e.g. getLibrary's "no library store") MUST survive as null — not be coerced
  // to undefined — or the app's `data === null` checks break on-device.
  test('"null" round-trips to a real null (not undefined)', async () => {
    await expect(call("null", "getLibrary")).resolves.toBeNull();
  });

  test("a real JSON result is still parsed", async () => {
    await expect(call(JSON.stringify({ ok: true }), "getState")).resolves.toEqual({ ok: true });
  });
});

describe("buildProxyBridge and page image bytes", () => {
  type Hook = (req: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  const proxy = (answer: (args: unknown[]) => unknown, sent: string[]) => {
    const native: NativeBridgeRuntime = {
      initBridge: async () => "",
      callBridge: async (_id, _method, argsJson) => (sent.push(argsJson), JSON.stringify(answer(JSON.parse(argsJson) as unknown[]))),
      disposeBridge: () => {},
    };
    return (buildProxyBridge("t", INFO, [], ["processPageImage"], native) as unknown as { processPageImage: Hook }).processPageImage;
  };

  test("bytes go out as base64 and come back as bytes", async () => {
    const sent: string[] = [];
    const hook = proxy(([req]) => ({ bytes: (req as { bytes: string }).bytes, layout: { width: 1, height: 1, ops: [] } }), sent);
    const bytes = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const out = await hook({ url: "u", headers: {}, context: { k: "v" }, bytes });
    expect(JSON.parse(sent[0]!)).toEqual([{ url: "u", headers: {}, context: { k: "v" }, bytes: "AAEC+vv8/f7/" }]);
    expect(out).toEqual({ bytes, layout: { width: 1, height: 1, ops: [] } });
    expect(out!.bytes).toBeInstanceOf(Uint8Array);
  });

  test("a call without bytes, and a null answer, cross unchanged", async () => {
    const sent: string[] = [];
    const hook = proxy(() => null, sent);
    await expect(hook({ url: "u", headers: {}, context: {}, width: 4, height: 5 })).resolves.toBeNull();
    expect(JSON.parse(sent[0]!)).toEqual([{ url: "u", headers: {}, context: {}, width: 4, height: 5 }]);
  });
});
