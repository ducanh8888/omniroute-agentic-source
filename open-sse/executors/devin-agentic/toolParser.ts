import { createHash } from "node:crypto";
import { asRecord, DevinAgenticBridgeError, type AnthropicTool, type JsonRecord } from "./types.ts";
import { findTagBlocks } from "../../utils/tagBlocks.ts";

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as JsonRecord)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => `${JSON.stringify(key)}:${stableJson(val)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function typeOf(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

function validateSchema(value: unknown, schema: JsonRecord, path: string): string[] {
  const errors: string[] = [];
  const expectedType = schema.type;
  if (typeof expectedType === "string") {
    const actual = typeOf(value);
    if (expectedType === "integer") {
      if (!Number.isInteger(value)) errors.push(`${path} must be integer`);
    } else if (actual !== expectedType) {
      errors.push(`${path} must be ${expectedType}, got ${actual}`);
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item) => item === value)) {
    errors.push(
      `${path} must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(", ")}`
    );
  }

  if (schema.type === "object" || (value && typeof value === "object" && !Array.isArray(value))) {
    const record = asRecord(value);
    const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
    for (const key of required) {
      if (!(key in record)) errors.push(`${path}.${key} is required`);
    }

    const properties = asRecord(schema.properties);
    for (const [key, propSchema] of Object.entries(properties)) {
      if (key in record)
        errors.push(...validateSchema(record[key], asRecord(propSchema), `${path}.${key}`));
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) errors.push(`${path}.${key} is not allowed`);
      }
    }
  }

  if (Array.isArray(value) && schema.items) {
    const itemSchema = asRecord(schema.items);
    value.forEach((item, index) =>
      errors.push(...validateSchema(item, itemSchema, `${path}[${index}]`))
    );
  }

  return errors;
}

// The summarizer agent sometimes reads the serialized conversation as someone else's
// finished "trace" and refuses with "tool access is unavailable" although tools are declared.
export function claimsMissingToolAccess(text: string): boolean {
  return (
    /\b(?:tool|tools|repository)\b[^.\n]{0,40}\b(?:access|execution|context)\b[^.\n]{0,60}\b(?:unavailable|not available|not exposed|not provided|missing)\b/i.test(
      text
    ) ||
    /\b(?:does not|did not) (?:expose|provide)\b[^.\n]{0,80}\btools?\b/i.test(text) ||
    /\b(?:execution )?trace (?:does not include|ended before|contains no)\b/i.test(text) ||
    /\bprior trace contains no\b/i.test(text) ||
    // Give-ups seen on agentRT read-only audits, some on the first turn (agent_runtime #2).
    /\bI['’]m sorry, but I (?:wasn['’]t able to|can['’]t|cannot|couldn['’]t) (?:complete|continue|finish)\b/i.test(
      text
    ) ||
    /\b(?:inspection |review |agent )?session ended before\b/i.test(text) ||
    /\bunable to (?:continue|complete)\b[^\n]{0,200}\b(?:not (?:been )?accessible|could not be inspected|tool call was not executed|(?:inspection|changes) (?:and [^\n]{0,60})?(?:were|was) not completed)\b/i.test(
      text
    )
  );
}

const SUMMARY_OPEN = "<summary>";
const SUMMARY_CLOSE = "</summary>";

/**
 * Detects a whole-response Devin "summarizer" progress report: an internal
 * `<summary>...</summary>` envelope with no `<tool>` request alongside it.
 * Mirrors the strict whole-string match used for `<tool>` above — a
 * narrative block that merely mentions "summary" inline must not match.
 * Returns the inner body, or null when the text is not a bare envelope.
 */
export function extractBareSummaryEnvelope(text: string): string | null {
  const trimmed = text.trim();
  // Anchored prefix/suffix checks instead of one `^<summary>\s*([\s\S]*?)\s*<\/summary>$`
  // pattern, whose overlapping whitespace classes are cubic on a long run of spaces.
  if (trimmed.length < SUMMARY_OPEN.length + SUMMARY_CLOSE.length) return null;
  if (!/^<summary>/i.test(trimmed) || !/<\/summary>$/i.test(trimmed)) return null;
  return trimmed.slice(SUMMARY_OPEN.length, trimmed.length - SUMMARY_CLOSE.length).trim();
}

/** A `<summary>` progress report whose closing tag Devin dropped (agent_runtime#7). */
export function isUnclosedSummaryEnvelope(text: string): boolean {
  const trimmed = text.trim();
  return /^<summary>/i.test(trimmed) && !/<\/summary>/i.test(trimmed);
}

const MAX_STRAY_CLOSERS = 4;

/**
 * Devin models (observed on Opus 5.5 and SWE-2) often close the envelope with one
 * extra `}` after an otherwise complete object. Only trailing closers are dropped,
 * and only when what remains is a complete JSON value, so no argument data is lost.
 */
export function parseToolJson(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    // fall through to stray-closer recovery
  }
  let candidate = source.trimEnd();
  for (let i = 0; i < MAX_STRAY_CLOSERS && /[}\]]$/.test(candidate); i++) {
    candidate = candidate.slice(0, -1).trimEnd();
    try {
      return JSON.parse(candidate);
    } catch {
      // keep trimming
    }
  }
  throw new DevinAgenticBridgeError("Devin tool request was not valid JSON", "invalid_tool_json");
}

/**
 * Returns the first complete JSON object starting at `start` (string-aware brace
 * matching), or null when the object is never closed.
 */
function sliceBalancedJsonObject(text: string, start: number): string | null {
  if (text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Devin models (observed on Opus 5.5 and SWE-2) sometimes drop `</tool>` and may
 * trail stray closers or unrelated tokens. Recover the single JSON object right
 * after a leading `<tool>`; an object that never closes is a repairable error, never
 * plain text for the client.
 */
function parseUnclosedToolEnvelope(text: string): string | null {
  const trimmed = text.trim();
  const openIndex = trimmed.search(/<tool>/i);
  if (openIndex < 0 || /<\/tool>/i.test(trimmed)) return null;
  if (openIndex > 0) {
    throw new DevinAgenticBridgeError(
      "Devin tool request must be a standalone tool envelope without narrative text",
      "mixed_tool_narrative"
    );
  }
  const bodyStart = trimmed.slice("<tool>".length).search(/\S/);
  const object =
    bodyStart < 0 ? null : sliceBalancedJsonObject(trimmed, "<tool>".length + bodyStart);
  if (!object) {
    throw new DevinAgenticBridgeError("Devin tool request was not valid JSON", "invalid_tool_json");
  }
  return object;
}

// Devin's own runtime exposes client tools as `proxy_<name>`; models leak that name.
const DEVIN_PROXY_TOOL_PREFIX = "proxy_";

function resolveDeclaredTool(name: string, tools: AnthropicTool[]): AnthropicTool | undefined {
  const exact = tools.find((candidate) => candidate.name === name);
  if (exact || !name.startsWith(DEVIN_PROXY_TOOL_PREFIX)) return exact;
  const unprefixed = name.slice(DEVIN_PROXY_TOOL_PREFIX.length);
  return tools.find((candidate) => candidate.name === unprefixed);
}

export function parseDevinToolRequest(text: string, tools: AnthropicTool[], idSeed = "") {
  // `text` is model output; scan forward once instead of matching `<tool>\s*([\s\S]*?)\s*<\/tool>`,
  // which is cubic on a long run of spaces after an unclosed tag.
  const matches = findTagBlocks(text, /<tool>/g, /<\/tool>/g).map((block) => ({
    whole: text.slice(block.start, block.end),
    inner: block.inner.trim(),
  }));
  if (matches.length === 0) {
    // Without declared tools an unclosed `<tool>` is just text.
    if (tools.length === 0) return null;
    const unclosed = parseUnclosedToolEnvelope(text);
    if (unclosed === null) return null;
    matches.push({ whole: text.trim(), inner: unclosed });
  }
  if (matches.length > 1) {
    // Models often batch several envelopes. Run only the first when it leads the output and
    // is valid on its own; the client returns its result and the model asks for the next one.
    if (text.trimStart().startsWith(matches[0].whole.trim())) {
      try {
        return buildToolRequest(matches[0].inner, tools, idSeed);
      } catch {
        // fall through to the original rejection
      }
    }
    throw new DevinAgenticBridgeError(
      "Devin response contained more than one tool request; parallel tool use is not supported",
      "multiple_tool_requests"
    );
  }

  if (text.trim() !== matches[0].whole.trim()) {
    throw new DevinAgenticBridgeError(
      "Devin tool request must be a standalone tool envelope without narrative text",
      "mixed_tool_narrative"
    );
  }

  return buildToolRequest(matches[0].inner, tools, idSeed);
}

function buildToolRequest(inner: string, tools: AnthropicTool[], idSeed: string) {
  const payload = asRecord(parseToolJson(inner || "{}"));

  const requestedName = typeof payload.name === "string" ? payload.name.trim() : "";
  if (!requestedName)
    throw new DevinAgenticBridgeError("Devin tool request is missing name", "missing_tool_name");

  const tool = resolveDeclaredTool(requestedName, tools);
  if (!tool) {
    throw new DevinAgenticBridgeError(
      `Devin requested unknown tool: ${requestedName}`,
      "unknown_tool"
    );
  }
  const name = tool.name;

  const input = asRecord(payload.arguments);
  const schema = tool.input_schema || { type: "object", properties: {} };
  const errors = validateSchema(input, schema, "arguments");
  if (errors.length > 0) {
    throw new DevinAgenticBridgeError(
      `Devin tool arguments failed schema validation: ${errors.join("; ")}`,
      "invalid_tool_arguments"
    );
  }

  const digest = createHash("sha256")
    .update(`${idSeed}:${name}:${stableJson(input)}`)
    .digest("hex")
    .slice(0, 16);
  return { id: `tool_devin_${digest}`, name, input };
}
