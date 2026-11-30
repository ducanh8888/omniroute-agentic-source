import { z } from "zod";

import { fetchUntrustedRemoteImage } from "@/shared/network/remoteImageFetch";
import { sniffCursorImageFormat } from "../../utils/cursorImages.ts";

// Codex rejects remote image URLs in input_image parts, so a native passthrough
// request has its remote images fetched and sent as data URIs instead.
// fetchUntrustedRemoteImage enforces the public-only SSRF guard (every DNS answer
// and every redirect hop is validated, and the connection is pinned to the
// validated address). The size and time limits below apply across the whole
// prefetch, not per image.
const MAX_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024;
const REMOTE_IMAGE_TIMEOUT_MS = 15_000;
const remoteImagePart = z.looseObject({
  type: z.literal("input_image"),
  image_url: z.string().trim().min(1),
});

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

async function inlineMessageImages(
  item: unknown,
  download: (url: string) => Promise<string>
): Promise<Record<string, unknown> | undefined> {
  const message = asRecord(item);
  if (!Array.isArray(message?.content) || (message.type && message.type !== "message")) return;
  if (typeof message.role === "string" && message.role.toLowerCase() === "assistant") return;

  const content: unknown[] = message.content;
  let updated: unknown[] | undefined;
  for (const [index, part] of content.entries()) {
    if (asRecord(part)?.type !== "input_image") continue;
    const parsed = remoteImagePart.safeParse(part);
    if (!parsed.success || /^data:/i.test(parsed.data.image_url)) continue;
    const imageUrl = await download(parsed.data.image_url);
    (updated ??= content.slice())[index] = { ...parsed.data, image_url: imageUrl };
  }
  if (updated) return { ...message, content: updated };
}

/**
 * Replace remote `input_image.image_url` values in a native Codex passthrough body
 * with data URIs. Returns the original body when nothing changes; never mutates it.
 * Throws when a download fails, is refused by the SSRF guard, exceeds the limits,
 * or the payload is not a supported image format.
 */
export async function inlineCodexRemoteImages(body: unknown, signal?: AbortSignal | null) {
  const record = asRecord(body);
  if (record?._nativeCodexPassthrough !== true) return body;

  let remainingBytes = MAX_REMOTE_IMAGE_BYTES;
  let downloadSignal: AbortSignal | undefined;
  const download = async (url: string) => {
    downloadSignal ??= AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS),
    ]);
    downloadSignal.throwIfAborted();
    const { buffer } = await fetchUntrustedRemoteImage(url, {
      maxBytes: remainingBytes,
      signal: downloadSignal,
      timeoutMs: REMOTE_IMAGE_TIMEOUT_MS,
    });
    const isBmp = buffer.length >= 14 && buffer[0] === 0x42 && buffer[1] === 0x4d;
    const format = sniffCursorImageFormat(buffer) ?? (isBmp ? "bmp" : undefined);
    if (!format) throw new Error("Unsupported remote Codex image format");
    remainingBytes -= buffer.length;
    return `data:image/${format};base64,${buffer.toString("base64")}`;
  };

  const items: unknown[] = Array.isArray(record.input) ? record.input : [record.input];
  let updated: unknown[] | undefined;
  for (const [index, item] of items.entries()) {
    const message = await inlineMessageImages(item, download);
    if (message) (updated ??= items.slice())[index] = message;
  }
  return updated ? { ...record, input: updated } : body;
}
