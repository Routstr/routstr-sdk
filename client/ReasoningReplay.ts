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

/**
 * Whether a chat body asks the upstream for thinking mode. Native DeepSeek
 * enables thinking explicitly (`thinking: {type: "enabled"}`) or through an
 * effort level (`reasoning_effort`, `reasoning.effort`); a reasoning model
 * may also default to it. Only the explicit forms are read here: the adapter
 * cannot know a model's default without provider metadata, so a request
 * carrying no thinking signal stays untouched. An explicit opt-out
 * (`thinking: {type: "disabled"}`, `thinking: false`,
 * `reasoning_effort: "none"`) always wins, because DeepSeek's own API treats
 * those as non-thinking requests.
 */
function thinkingRequested(body: Record<string, unknown>): boolean {
  if (body.thinking === false || body.enable_thinking === false) return false;
  if (record(body.thinking)) {
    if (body.thinking.type === "disabled") return false;
    if (body.thinking.type === "enabled") return true;
  }
  if (body.thinking === true || body.enable_thinking === true) return true;
  const template = record(body.chat_template_kwargs) ? body.chat_template_kwargs : undefined;
  if (template?.thinking === true) return true;
  const efforts = [
    body.reasoning_effort,
    record(body.reasoning) ? body.reasoning.effort : undefined,
    template?.reasoning_effort,
  ];
  return efforts.some((effort) => {
    if (typeof effort !== "string") return false;
    const normalized = effort.trim().toLowerCase();
    // `none` is the OpenAI literal for "no reasoning"; DeepSeek's own
    // `thinking: {type: "disabled"}` is handled above.
    return normalized !== "" && normalized !== "none" && normalized !== "disabled";
  });
}

/**
 * Replay assistant reasoning to DeepSeek's native API.
 *
 * DeepSeek accepts `reasoning_content` but does not read OpenRouter-style
 * `reasoning_details`. A valid non-empty `reasoning_content` is always kept
 * verbatim. When it is absent or empty, an unsigned `reasoning.text` detail
 * set is converted and the now-redundant safe details are dropped. When no
 * replayable text exists, an assistant turn carrying tool calls gets
 * `reasoning_content: ""` — DeepSeek requires the key to exist there — while
 * signed, encrypted, opaque or otherwise unknown details stay in place,
 * never flattened or discarded.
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

  const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
  if (hasToolCalls && content !== "") return { ...message, reasoning_content: "" };
  return message;
}

/** Build the wire body for this attempt without modifying the retry input. */
export function applyAttemptReasoningReplay(body: unknown, path: string, selector?: string): unknown {
  if (!selector || !path.split("?", 1)[0]!.replace(/\/+$/, "").endsWith("/chat/completions") ||
      !record(body) || !Array.isArray(body.messages)) return body;

  let adapt: (message: unknown) => unknown;
  if (OPENCODE_DEEPSEEK_FLASH_IDS.has(selectorModelId(selector) ?? "") &&
      whitelistedModelPathRoute(selector, OPENCODE_CHAT_ROUTES)) {
    adapt = adaptAssistant;
  } else if (whitelistedModelPathRoute(selector, DEEPSEEK_NATIVE_ROUTES) &&
             thinkingRequested(body)) {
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
