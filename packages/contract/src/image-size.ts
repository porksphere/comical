/**
 * An encoded image's pixel size and format, read from its header. Plain arithmetic over bytes, so a
 * host measures a page image with it and a bridge that was handed the bytes does too.
 */
export type ImageFormat = "jpeg" | "png" | "webp" | "gif" | "avif";

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** AVIF keeps its size in an `ispe` box inside `meta`; boxes are walked, not scanned for, so a stray match in pixel data can't lie. */
function avifSize(b: Uint8Array): { width: number; height: number } | undefined {
  const walk = (start: number, end: number, depth: number): { width: number; height: number } | undefined => {
    let i = start;
    while (i + 8 <= end && depth < 6) {
      let size = u32be(b, i);
      const type = ascii(b, i + 4, 4);
      let header = 8;
      if (size === 1 && i + 16 <= end) {
        size = u32be(b, i + 8) * 2 ** 32 + u32be(b, i + 12);
        header = 16;
      } else if (size === 0) {
        size = end - i;
      }
      if (size < header || i + size > end) return undefined;
      if (type === "ispe" && size >= header + 12) {
        return { width: u32be(b, i + header + 4), height: u32be(b, i + header + 8) };
      }
      // `meta` is a full box: four bytes of version and flags before its children.
      if (type === "meta" || type === "iprp" || type === "ipco") {
        const found = walk(i + header + (type === "meta" ? 4 : 0), i + size, depth + 1);
        if (found) return found;
      }
      i += size;
    }
    return undefined;
  };
  return walk(0, b.length, 0);
}

/**
 * An encoded image's pixel size and format, read from its header: PNG, GIF, WebP (lossy, lossless,
 * extended), JPEG and AVIF. Undefined for anything else or a buffer too short to say.
 */
export function imageSize(b: Uint8Array): { width: number; height: number; format: ImageFormat } | undefined {
  if (b.length < 24) return undefined;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { width: u32be(b, 16), height: u32be(b, 20), format: "png" };
  }
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { width: b[6]! | (b[7]! << 8), height: b[8]! | (b[9]! << 8), format: "gif" };
  }
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const fmt = ascii(b, 12, 4);
    if (fmt === "VP8 ") {
      return { width: (b[26]! | (b[27]! << 8)) & 0x3fff, height: (b[28]! | (b[29]! << 8)) & 0x3fff, format: "webp" };
    }
    if (fmt === "VP8L") {
      const b0 = b[21]!, b1 = b[22]!, b2 = b[23]!, b3 = b[24]!;
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { width, height, format: "webp" };
    }
    if (fmt === "VP8X") {
      const width = 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16));
      const height = 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16));
      return { width, height, format: "webp" };
    }
    return undefined;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: u16be(b, i + 5), width: u16be(b, i + 7), format: "jpeg" };
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) {
        i += marker === 0xff ? 1 : 2;
        continue;
      }
      i += 2 + u16be(b, i + 2);
    }
    return undefined;
  }
  if (ascii(b, 4, 4) === "ftyp" && /^avi[fs]$/.test(ascii(b, 8, 4))) {
    const size = avifSize(b);
    return size ? { ...size, format: "avif" } : undefined;
  }
  return undefined;
}
