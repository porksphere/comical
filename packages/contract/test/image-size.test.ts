/** Reading an encoded image's pixel size and format from its header. */
import { describe, expect, test } from "bun:test";
import { imageSize } from "../src/index.ts";

describe("imageSize", () => {
  const box = (type: string, body: number[]) => {
    const size = 8 + body.length;
    return [size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, ...[...type].map((c) => c.charCodeAt(0)), ...body];
  };
  const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

  test("png, gif, jpeg, webp", () => {
    expect(imageSize(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, ...u32(1200), ...u32(1800), 0, 0, 0, 0]))).toEqual({ width: 1200, height: 1800, format: "png" });
    expect(imageSize(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x2c, 0x01, 0x90, 0x01, ...new Array(20).fill(0)]))).toEqual({ width: 300, height: 400, format: "gif" });
    // SOI, an APP0 segment to skip, then SOF0 with height 1500, width 1000.
    const jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x05, 0xdc, 0x03, 0xe8, 3, 0, 0, 0, 0, 0, 0, 0];
    expect(imageSize(Uint8Array.from(jpeg))).toEqual({ width: 1000, height: 1500, format: "jpeg" });
    const vp8x = [...[..."RIFF"].map((c) => c.charCodeAt(0)), 0, 0, 0, 0, ...[..."WEBPVP8X"].map((c) => c.charCodeAt(0)), 10, 0, 0, 0, 0, 0, 0, 0, 0xff, 0x07, 0, 0x7f, 0x0c, 0];
    expect(imageSize(Uint8Array.from(vp8x))).toEqual({ width: 2048, height: 3200, format: "webp" });
  });

  test("avif reads ispe inside meta/iprp/ipco", () => {
    const ispe = box("ispe", [0, 0, 0, 0, ...u32(800), ...u32(12000)]);
    const meta = box("meta", [0, 0, 0, 0, ...box("hdlr", [0, 0, 0, 0, 0, 0, 0, 0]), ...box("iprp", box("ipco", ispe))]);
    const avif = [...box("ftyp", [..."avif"].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0])), ...meta];
    expect(imageSize(Uint8Array.from(avif))).toEqual({ width: 800, height: 12000, format: "avif" });
  });

  test("not an image, or too short to say", () => {
    expect(imageSize(new TextEncoder().encode("<!DOCTYPE html><html>hello there friend</html>"))).toBeUndefined();
    expect(imageSize(Uint8Array.from([0x89, 0x50]))).toBeUndefined();
  });
});
