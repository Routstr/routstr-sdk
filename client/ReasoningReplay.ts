import { selectorModelId, whitelistedModelPathRoute } from "../utils/modelPaths";

// The proxy node's URL is not the upstream identity: a request to
// https://ai.redsh1ft.com/v1/chat/completions may be routed to any upstream,
// and only the x-routstr-model-path selector names the real target. Match the
// explicit routes below, never the HTTP destination or the model name.

// OpenCode's catalog declares interleaved.field = reasoning_content for this
// model (models.dev, provider "opencode"). Match only the explicit chat route,
// not localhost pins or OpenRouter's [deepseek] endpoint.
const OPENCODE_CHAT_ROUTES = [
  { url: "https://opencode.ai/inference/openai/v1" },
  { url: "https://opencode.ai/inference/openai/v1/" },
];
const OPENCODE_DEEPSEEK_FLASH_IDS = new Set([
  "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1017",
]);

// DeepSeek's native API requires reasoning_content to be replayed in thinking
// mode. Its base URL is the route's root or /v1; a trailing slash on /v1 names
// the same upstream. OpenRouter's [deepseek] endpoint is a different provider
// with a different replay schema and must not match.
const DEEPSEEK_NATIVE_ROUTES = [
  { url: "https://api.deepseek.com" },
  { url: "https://api.deepseek.com/v1" },
  { url: "https://api.deepseek.com/v1/" },
];

// Fireworks' OpenAI-compatible endpoint accepts reasoning_content on replayed
// assistant messages, but validates strictly and rejects unknown fields,
// including OpenRouter-style reasoning_details. Match only the direct route:
// OpenRouter's [fireworks] endpoint is a different provider that accepts
// reasoning_details and must not match.
const FIREWORKS_CHAT_ROUTES = [
  { url: "https://api.fireworks.ai/inference/v1" },
  { url: "https://api.fireworks.ai/inference/v1/" },
];

const PLAIN_DETAIL_KEYS = new Set(["type", "text", "signature", "format", "index", "id"]);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function plainReasoningText(details: unknown[]): string | undefined {
  let text = "";
  for (const detail of details) {
    if (!record(detail) || detail.type !== "reasoning.text" ||
        typeof detail.text !== "string" || detail.signature != null ||
        (detail.format != null && detail.format !== "unknown") ||
        // Only consume the known unsigned text shape. Unknown metadata may
        // be needed to replay this block on its originating provider.
        Object.keys(detail).some((key) => !PLAIN_DETAIL_KEYS.has(key))) {
      return undefined;
    }
    text += detail.text;
  }
  return text;
}

function adaptAssistant(message: unknown): unknown {
  if (!record(message) || message.role !== "assistant" || message.reasoning_opaque != null) return message;
  const { reasoning_details: details, reasoning_content: content } = message;
  if (content != null && typeof content !== "string") return message;

  if (!Array.isArray(details) || details.length === 0) return message;
  const text = plainReasoningText(details);
  // Don't discard opaque structures or collapse two conflicting copies.
  if (text === undefined || (content && content !== text)) return message;
  const { reasoning_details: _details, ...rest } = message;
  return { ...rest, reasoning_content: text };
}

// Native chat defaults to thinking. Its explicit toggle takes precedence over
// effort (https://api-docs.deepseek.com/api/create-chat-completion).
function nativeThinkingEnabled(body: Record<string, unknown>): boolean {
  if (record(body.thinking)) {
    if (body.thinking.type === "disabled") return false;
    if (body.thinking.type === "enabled") return true;
  }
  // Also respect the compatibility opt-outs used by routed clients.
  if (body.thinking === false || body.enable_thinking === false) return false;
  const template = record(body.chat_template_kwargs) ? body.chat_template_kwargs : undefined;
  const effort = body.reasoning_effort ?? (record(body.reasoning) ? body.reasoning.effort : undefined)
    ?? template?.reasoning_effort;
  return typeof effort !== "string" || !["none", "disabled"].includes(effort.trim().toLowerCase());
}

/**
 * Adapt a replayed assistant turn for Fireworks' strict chat schema.
 *
 * Fireworks accepts `reasoning_content` but rejects `reasoning_details` as an
 * unknown input field (HTTP 400 "Extra inputs are not permitted"). A valid
 * non-empty `reasoning_content` is kept verbatim. When it is absent or empty,
 * an unsigned `reasoning.text` detail set is converted; otherwise the details
 * are dropped rather than sent. Signed, encrypted, opaque or unknown details
 * cannot be flattened, but they still must not reach the strict schema.
 */
function adaptFireworksAssistant(message: unknown): unknown {
  if (!record(message) || message.role !== "assistant" ||
      !Object.hasOwn(message, "reasoning_details")) return message;
  const { reasoning_details: details, ...rest } = message;
  const content = message.reasoning_content;
  if (content != null && typeof content !== "string") return rest;
  if (typeof content === "string" && content.length > 0) return rest;

  const text = Array.isArray(details) && details.length > 0
    ? plainReasoningText(details)
    : undefined;
  if (text !== undefined && text !== "") return { ...rest, reasoning_content: text };
  return rest;
}

/**
 * Replay assistant reasoning to DeepSeek's native API.
 *
 * DeepSeek accepts `reasoning_content` but does not read OpenRouter-style
 * `reasoning_details`. A valid non-empty `reasoning_content` is always kept
 * verbatim. When it is absent or empty, an unsigned `reasoning.text` detail
 * set is converted and the now-redundant safe details are dropped. When no
 * replayable text exists, backfill every assistant turn. DeepSeek requires
 * replay even for ordinary answers when tools are supplied, and ignores it
 * when tools are absent (https://api-docs.deepseek.com/guides/thinking_mode).
 * Signed, encrypted, opaque or otherwise unknown details stay in place.
 */
function adaptNativeAssistant(message: unknown): unknown {
  if (!record(message) || message.role !== "assistant") return message;
  const { reasoning_details: details, reasoning_content: content } = message;
  if (content != null && typeof content !== "string") return message;
  if (typeof content === "string" && content.length > 0) return message;

  const text = Array.isArray(details) && details.length > 0
    ? plainReasoningText(details)
    : undefined;
  if (text !== undefined && text !== "") {
    const { reasoning_details: _details, ...rest } = message;
    return { ...rest, reasoning_content: text };
  }

  return content === "" ? message : { ...message, reasoning_content: "" };
}

/** Build the wire body for this attempt without modifying the retry input. */
export function applyAttemptReasoningReplay(body: unknown, path: string, selector?: string): unknown {
  if (!selector || !path.split("?", 1)[0]!.replace(/\/+$/, "").endsWith("/chat/completions") ||
      !record(body) || !Array.isArray(body.messages)) return body;

  let adapt: (message: unknown) => unknown;
  if (OPENCODE_DEEPSEEK_FLASH_IDS.has(selectorModelId(selector) ?? "") &&
      whitelistedModelPathRoute(selector, OPENCODE_CHAT_ROUTES)) {
    adapt = adaptAssistant;
  } else if (whitelistedModelPathRoute(selector, FIREWORKS_CHAT_ROUTES)) {
    adapt = adaptFireworksAssistant;
  } else if (whitelistedModelPathRoute(selector, DEEPSEEK_NATIVE_ROUTES) &&
             nativeThinkingEnabled(body)) {
    adapt = adaptNativeAssistant;
  } else {
    return body;
  }

  const originalMessages = body.messages;
  const messages = originalMessages.map(adapt);
  return messages.some((message, index) => message !== originalMessages[index])
    ? { ...body, messages }
    : body;
}
