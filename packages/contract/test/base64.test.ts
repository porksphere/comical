/** Base64 both ways, in plain JS: against the platform's own, on the edges, and on untidy input. */
import { describe, expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "../src/index.ts";

const noise = (n: number) => {
  const b = new Uint8Array(n);
  let x = 0x9e3779b9;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = x & 255;
  }
  return b;
};

describe("bytesToBase64", () => {
  test("matches the platform for every tail length, across a chunk boundary", () => {
    for (const n of [0, 1, 2, 3, 4, 5, 6143, 6144, 6145, 6146, 20_000]) {
      const bytes = noise(n);
      expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    }
  });
  test("encodes a view, not its whole buffer", () => {
    const view = noise(64).subarray(10, 21);
    expect(bytesToBase64(view)).toBe(Buffer.from(view).toString("base64"));
  });
});

describe("base64ToBytes", () => {
  test("round-trips every tail length", () => {
    for (const n of [0, 1, 2, 3, 4, 5, 1000, 6145, 100_003]) {
      const bytes = noise(n);
      expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    }
  });
  test("unpadded input decodes", () => {
    expect([...base64ToBytes("AQI")]).toEqual([1, 2]);
    expect([...base64ToBytes("AQ")]).toEqual([1]);
  });
  test("whitespace and stray characters are skipped, wherever they fall", () => {
    const bytes = noise(300);
    const wrapped = bytesToBase64(bytes).replace(/(.{76})/g, "$1\r\n");
    expect(base64ToBytes(wrapped)).toEqual(bytes);
    expect([...base64ToBytes(" A Q\nI D\u2028BA== ")]).toEqual([1, 2, 3, 4]);
  });
  test("every byte value survives", () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(base64ToBytes(bytesToBase64(all))).toEqual(all);
  });
});
