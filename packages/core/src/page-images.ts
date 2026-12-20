/**
 * Page image processing (`Page.process`, `BridgeInfo.images.process`): what the image route does
 * for a page whose bridge has a say in how its image is shown. The bridge does the work; this only
 * asks it, measures what comes back and checks the layout. No pixel work happens on a host: the
 * route hands back the bytes and the bridge's layout, and the client draws the layout natively
 * where it decodes the image.
 */
import {
  type BridgeInfo,
  type ImageFormat,
  type PageImageLayout,
  type PageImageRequest,
  type PageImageResult,
  imageSize,
} from "@comical/contract";
import { BridgeContractError, ComicalError } from "./errors.ts";

/** Throws unless every rectangle of `layout` lies inside its image: the served `width × height` for a source, the output for a destination. */
export function checkPageImageLayout(layout: PageImageLayout, width: number, height: number): void {
  const inside = (r: { x: number; y: number; w: number; h: number }, w: number, h: number) => r.x + r.w <= w && r.y + r.h <= h;
  for (const [i, op] of layout.ops.entries()) {
    if (!inside(op.src, width, height)) {
      throw new BridgeContractError(`processPageImage: op ${i} reads outside the ${width}×${height} image`);
    }
    if (!inside(op.dst, layout.width, layout.height)) {
      throw new BridgeContractError(`processPageImage: op ${i} draws outside the ${layout.width}×${layout.height} output`);
    }
  }
}

/** The processing hook of a loaded bridge (already validating its input and output). */
export interface PageImageProcessor {
  processPageImage?(req: PageImageRequest): Promise<PageImageResult | null>;
}

export interface ProcessedPageImage {
  bytes: Uint8Array;
  /** Present when the bridge laid the image out; absent means draw it as it is. */
  layout?: PageImageLayout;
  /** The served image's format, when its header says. */
  format?: ImageFormat;
}

/**
 * Process one fetched page image: ask the bridge, with the bytes only if it declares them, and
 * check its answer against the image that will be served. A bridge that declares no processing is
 * never asked, whatever methods it appears to have.
 */
export async function processPageImage(opts: {
  info: Pick<BridgeInfo, "id" | "images">;
  bridge: PageImageProcessor;
  url: string;
  bytes: Uint8Array;
  headers: Record<string, string>;
  context: Record<string, string>;
}): Promise<ProcessedPageImage> {
  const declared = opts.info.images?.process;
  let size = imageSize(opts.bytes);
  const result: ProcessedPageImage = { bytes: opts.bytes };
  if (size) result.format = size.format;
  if (!declared || !opts.bridge.processPageImage) return result;

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers)) headers[k.toLowerCase()] = v;
  const req: PageImageRequest = { url: opts.url, headers, context: opts.context };
  if (size && size.width > 0 && size.height > 0) {
    req.width = size.width;
    req.height = size.height;
  }
  // A copy: a bridge in this process could otherwise change the served image by writing to the one
  // it was handed, which a bridge behind a channel cannot.
  if (declared.bytes) req.bytes = opts.bytes.slice();

  const answer = await opts.bridge.processPageImage(req);
  if (!answer) return result;
  if (answer.bytes) {
    if (!declared.bytes) {
      throw new BridgeContractError(`processPageImage: ${opts.info.id} returned bytes without declaring images.process.bytes`);
    }
    // A view of this realm over the bridge's buffer (see `bytesSchema`).
    result.bytes = new Uint8Array(answer.bytes.buffer, answer.bytes.byteOffset, answer.bytes.byteLength);
    size = imageSize(result.bytes);
    if (size) result.format = size.format;
    else delete result.format;
  }
  if (answer.layout) {
    if (!size || size.width < 1 || size.height < 1) {
      throw new ComicalError(`page image from ${opts.info.id} has no readable size to lay out`);
    }
    checkPageImageLayout(answer.layout, size.width, size.height);
    result.layout = answer.layout;
  }
  return result;
}
