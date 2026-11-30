/**
 * #20941: Antigravity answers an outdated client version with HTTP 200 and an
 * assistant message ("This version of Antigravity is no longer supported. Please
 * download and install the latest version..."). The combo quality gate treats
 * that notice as a failed target so the next target is tried.
 *
 * The pattern is anchored at the start of the completion and limited to the
 * first-party client names, so an ordinary answer such as "This version of
 * Python is no longer supported, so upgrade to 3.12." stays valid.
 */

import { sanitizeErrorMessage } from "../../utils/errorSanitization.ts";

export const CLIENT_VERSION_UNSUPPORTED_CONTENT_PATTERN =
  /^\s*this\s+version\s+of\s+(?:antigravity|agy)\s+is\s+no\s+longer\s+supported\b/i;

/** Stop holding back a streaming response once this many text chars were peeked. */
export const CLIENT_VERSION_NOTICE_PEEK_CHAR_CAP = 512;

const CLIENT_VERSION_NOTICE_PHRASES = [
  "this version of antigravity is no longer supported",
  "this version of agy is no longer supported",
] as const;

export interface ClientVersionUnsupportedFailure {
  status: number;
  type: string;
  code: string;
  message?: string;
  requestScoped: boolean;
  retryable: boolean;
}

/**
 * The notice is a property of the client build, not of one model, but the
 * quality-failure branch of executeTargetAttempt.ts only knows a per-(provider,
 * connection, model) lockout. The notice fails over to the next target
 * immediately and the lockout is recorded for the model that returned it.
 * requestScoped stays false so the failure still counts against the connection.
 */
export function buildClientVersionUnsupportedFailure(
  text: string
): ClientVersionUnsupportedFailure {
  const message = sanitizeErrorMessage(text).slice(0, 300);
  return {
    status: 410,
    type: "model_unavailable",
    code: "client_version_unsupported",
    ...(message ? { message } : {}),
    requestScoped: false,
    retryable: false,
  };
}

export function isClientVersionUnsupportedText(text: string): boolean {
  return CLIENT_VERSION_UNSUPPORTED_CONTENT_PATTERN.test(text);
}

/** True while `rawText` can still grow into the client-version notice. */
export function couldBeClientVersionNoticePrefix(rawText: string): boolean {
  const normalized = rawText.trimStart().toLowerCase().replace(/\s+/g, " ");
  if (!normalized) return true;
  return CLIENT_VERSION_NOTICE_PHRASES.some((phrase) => phrase.startsWith(normalized));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function textOfParts(parts: unknown): string {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function geminiCandidateText(json: Record<string, unknown>): string {
  const candidates = Array.isArray(json.candidates)
    ? json.candidates
    : isRecord(json.response) && Array.isArray(json.response.candidates)
      ? json.response.candidates
      : null;
  const first = candidates && isRecord(candidates[0]) ? candidates[0] : null;
  return first && isRecord(first.content) ? textOfParts(first.content.parts) : "";
}

/**
 * Assistant text of a non-streaming body: OpenAI chat completions, Claude
 * messages, Responses API and Gemini shapes.
 */
export function extractNonStreamingAssistantText(json: Record<string, unknown>): string {
  if (Array.isArray(json.choices)) {
    const first = isRecord(json.choices[0]) ? json.choices[0] : null;
    if (!first) return "";
    const message = isRecord(first.message) ? first.message : null;
    if (message) return textOfParts(message.content);
    return typeof first.text === "string" ? first.text : "";
  }
  if (Array.isArray(json.content)) return textOfParts(json.content);
  if (Array.isArray(json.output)) {
    return json.output
      .map((item) => (isRecord(item) && item.type === "message" ? textOfParts(item.content) : ""))
      .join("");
  }
  return geminiCandidateText(json);
}

export interface StreamingTextSignal {
  /** Visible assistant text carried by this event ("" when none). */
  text: string;
  /** The event carries a non-text signal (tool call, reasoning, ...). */
  nonText: boolean;
}

function openAiChunkSignal(choices: unknown[]): StreamingTextSignal {
  let text = "";
  let nonText = false;
  for (const choice of choices) {
    const delta = isRecord(choice) && isRecord(choice.delta) ? choice.delta : null;
    if (!delta) continue;
    if (typeof delta.content === "string") text += delta.content;
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) nonText = true;
    for (const key of ["reasoning_content", "reasoning", "reasoning_details", "thinking"]) {
      const value = delta[key];
      if ((typeof value === "string" && value.length > 0) || (value && typeof value === "object"))
        nonText = true;
    }
  }
  return { text, nonText };
}

function responsesEventSignal(parsed: Record<string, unknown>, type: string): StreamingTextSignal {
  if (type === "response.output_text.delta") {
    return { text: typeof parsed.delta === "string" ? parsed.delta : "", nonText: false };
  }
  if (type === "response.output_item.added") {
    const item = isRecord(parsed.item) ? parsed.item : null;
    return { text: "", nonText: item?.type !== "message" };
  }
  if (type === "response.content_part.added") {
    const part = isRecord(parsed.part) ? parsed.part : null;
    const isText = part?.type === "output_text";
    return { text: isText && typeof part.text === "string" ? part.text : "", nonText: !isText };
  }
  return { text: "", nonText: true };
}

function claudeEventSignal(parsed: Record<string, unknown>, type: string): StreamingTextSignal {
  if (type === "content_block_delta") {
    const delta = isRecord(parsed.delta) ? parsed.delta : null;
    if (delta?.type === "text_delta") {
      return { text: typeof delta.text === "string" ? delta.text : "", nonText: false };
    }
  }
  return { text: "", nonText: true };
}

/**
 * Classify one parsed SSE payload that the quality gate already recognised as
 * carrying content. Unknown shapes are reported as non-text so the gate stops
 * holding the stream back.
 */
export function extractStreamingTextSignal(
  parsed: Record<string, unknown>,
  eventType: string
): StreamingTextSignal {
  if (Array.isArray(parsed.choices)) return openAiChunkSignal(parsed.choices);
  const type = typeof parsed.type === "string" ? parsed.type : eventType;
  if (type.startsWith("response.")) return responsesEventSignal(parsed, type);
  if (Array.isArray(parsed.candidates) || isRecord(parsed.response)) {
    const candidates = Array.isArray(parsed.candidates)
      ? parsed.candidates
      : isRecord(parsed.response) && Array.isArray(parsed.response.candidates)
        ? parsed.response.candidates
        : [];
    let text = "";
    let nonText = false;
    for (const candidate of candidates) {
      const content = isRecord(candidate) && isRecord(candidate.content) ? candidate.content : null;
      for (const part of Array.isArray(content?.parts) ? content.parts : []) {
        if (!isRecord(part)) continue;
        if (typeof part.text === "string" && part.thought !== true) text += part.text;
        else nonText = true;
      }
    }
    return { text, nonText };
  }
  return claudeEventSignal(parsed, type);
}

/** Incremental state for the streaming notice peek. */
export interface ClientVersionPeekState {
  textBuffer: string;
  /** A content signal was observed (possibly held back while peeking). */
  sawContent: boolean;
  checkDone: boolean;
}

export function createClientVersionPeekState(): ClientVersionPeekState {
  return { textBuffer: "", sawContent: false, checkDone: false };
}

/**
 * Feed one content-bearing SSE payload. Returns "content" when the stream can
 * be forwarded, "error" when the notice was detected, or null to keep peeking
 * because the text so far can still become the notice.
 */
export function evaluateClientVersionChunk(
  parsed: Record<string, unknown>,
  eventType: string,
  state: ClientVersionPeekState
): "content" | "error" | null {
  state.sawContent = true;
  if (state.checkDone) return "content";
  const signal = extractStreamingTextSignal(parsed, eventType);
  if (signal.nonText) {
    state.checkDone = true;
    return "content";
  }
  state.textBuffer += signal.text;
  if (isClientVersionUnsupportedText(state.textBuffer)) return "error";
  if (
    state.textBuffer.length >= CLIENT_VERSION_NOTICE_PEEK_CHAR_CAP ||
    !couldBeClientVersionNoticePrefix(state.textBuffer)
  ) {
    state.checkDone = true;
    return "content";
  }
  return null;
}
