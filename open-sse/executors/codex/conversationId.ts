import { createHash } from "node:crypto";

function firstUserText(body: Record<string, unknown> | null | undefined): string | null {
  if (!body) return null;
  const textOf = (content: unknown): string | null => {
    if (typeof content === "string") return content.trim() || null;
    if (Array.isArray(content)) {
      for (const part of content) {
        const t = (part as { text?: unknown })?.text;
        if (typeof t === "string" && t.trim()) return t.trim();
      }
    }
    return null;
  };
  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : null;
  if (typeof body.input === "string") return body.input.trim() || null;
  if (!items) return null;
  for (const item of items) {
    const rec = item as { role?: unknown; content?: unknown };
    if (rec?.role !== "user") continue;
    const text = textOf(rec.content);
    if (text) return text.slice(0, 4096);
  }
  return null;
}

function hashToUuid(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  // RFC 4122 layout (version 5 / variant 10) so it has the same shape as the
  // per-conversation UUID the official Codex client sends.
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Per-conversation Codex session id when the caller sent none of its own.
 * The official client uses one UUID per conversation; falling back to the
 * account-wide workspace id put every conversation on an account under one id
 * (and one prompt-cache partition). Derived from the first user turn only — the
 * header and the body's prompt_cache_key are computed separately from the same
 * body, so both must come out identical — and salted with the workspace so two
 * accounts never share it.
 */
export function deriveCodexConversationId(
  body: Record<string, unknown> | null | undefined,
  workspaceId: unknown
): string | null {
  const salt = typeof workspaceId === "string" ? workspaceId : "";
  const text = firstUserText(body);
  return text ? hashToUuid(`turn\0${salt}\0${text}`) : null;
}
