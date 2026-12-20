/**
 * `Bridge.processPageImage` over a channel that carries only JSON text, which is how a host reaches
 * a bridge running in another engine. Every other method's arguments and results are JSON already;
 * this one's `bytes` are not, so both ends of such a channel pass them through here, as base64.
 * A channel that carries binary has no use for it.
 */
import { base64ToBytes, bytesToBase64 } from "./base64.ts";

export const PROCESS_PAGE_IMAGE = "processPageImage";

/** A request or a result with its `bytes`, if any, as base64. Null and anything without bytes pass through. */
export function pageImageToWire(value: object | null | undefined): unknown {
  const bytes = (value as { bytes?: Uint8Array } | null | undefined)?.bytes;
  return bytes === undefined ? value : { ...value, bytes: bytesToBase64(bytes) };
}

/** The inverse of {@link pageImageToWire}, on a parsed value. */
export function pageImageFromWire<T>(value: unknown): T {
  const text = (value as { bytes?: unknown } | null | undefined)?.bytes;
  return (typeof text === "string" ? { ...(value as object), bytes: base64ToBytes(text) } : value) as T;
}
