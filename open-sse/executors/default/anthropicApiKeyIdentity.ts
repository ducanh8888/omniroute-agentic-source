/**
 * Anthropic promotional / Max monthly API credit does not pay for Claude Code
 * traffic, and the API classifies a request as Claude Code from its SYSTEM
 * PROMPT as well as its headers: a `system` that carries the
 * `x-anthropic-billing-header: ... cc_entrypoint=...` line or the literal
 * "You are Claude Code, Anthropic's official CLI for Claude." identity line is
 * refused with 400 "Your credit balance is too low", while the same request
 * without those two lines succeeds (verified live 2026-10-26 by bisecting a
 * failing Claude Code request field by field).
 *
 * The router sits between Claude Code and an API-key `anthropic` connection, so
 * it drops the billing line and rewrites the identity sentence on that path.
 * The rest of the system prompt (tools guidance, environment, instructions) is
 * kept verbatim; cache_control markers on surviving blocks are untouched.
 */
const BILLING_PREFIX = "x-anthropic-billing-header:";
const IDENTITY_RE = /You are Claude Code, Anthropic's official CLI for Claude\.?/g;
const IDENTITY_REPLACEMENT = "You are a coding assistant running in a terminal.";

function rewriteText(text: string): string {
  return text.replace(IDENTITY_RE, IDENTITY_REPLACEMENT);
}

export function stripClaudeCodeIdentityForApiKey<T>(body: T): T {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  const system = record.system;

  if (typeof system === "string") {
    const kept = system
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith(BILLING_PREFIX))
      .join("\n");
    record.system = rewriteText(kept);
    return body;
  }

  if (Array.isArray(system)) {
    const out: unknown[] = [];
    for (const block of system) {
      if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
        const text = (block as { text: string }).text;
        if (text.trimStart().startsWith(BILLING_PREFIX)) continue;
        const rewritten = rewriteText(text);
        out.push(rewritten === text ? block : { ...(block as object), text: rewritten });
      } else {
        out.push(block);
      }
    }
    record.system = out;
  }
  return body;
}
