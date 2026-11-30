import { describe, expect, it } from "vitest";
import { applyAttemptReasoningReplay } from "../../client/ReasoningReplay";
import { deepSeekModelPath } from "../../utils/modelPaths";

const model = "deepseek-v4.1-flash-1017";
const url = "https://opencode.ai/inference/openai/v1";
const chat = "/v1/chat/completions";
const selector = deepSeekModelPath(model, { url });
const detail = (text: string) => ({ type: "reasoning.text", text, format: "unknown", index: 0 });
const details = [detail("first "), detail("second")];

function adapt(messages: unknown[]) {
  return applyAttemptReasoningReplay({ messages }, chat, selector);
}

describe("OpenCode DeepSeek reasoning replay", () => {
  it("converts unsigned details in order without modifying input", () => {
    const assistant = Object.freeze({ role: "assistant", content: null, tool_calls: [{ id: "call" }],
      reasoning_details: Object.freeze(details) });
    const user = { role: "user", content: "next" };
    const messages = [assistant, user];
    expect(adapt(messages)).toEqual({ messages: [
      { role: "assistant", content: null, tool_calls: [{ id: "call" }], reasoning_content: "first second" },
      user,
    ] });
    expect(assistant.reasoning_details).toEqual(details);
    expect(assistant).not.toHaveProperty("reasoning_content");
  });

  it("restores plain text over an empty Pi backfill and deduplicates matching content", () => {
    for (const reasoning_content of ["", "first second"]) {
      expect(adapt([{ role: "assistant", reasoning_content, reasoning_details: details }])).toEqual({
        messages: [{ role: "assistant", reasoning_content: "first second" }],
      });
    }
  });

  it("does not fabricate reasoning or touch native reasoning", () => {
    const tool = { role: "assistant", content: null, tool_calls: [{ id: "call" }] };
    const ordinary = { role: "assistant", content: "plain answer" };
    const native = { ...tool, reasoning_content: "native" };
    expect(adapt([tool, ordinary, native])).toEqual({
      messages: [tool, ordinary, native],
    });
  });

  it("preserves signed, encrypted, opaque, unknown and conflicting replay", () => {
    const messages = [
      { reasoning_details: [{ ...detail("signed"), signature: "sig" }] },
      { reasoning_details: [detail("plain"), { type: "reasoning.encrypted", data: "opaque" }] },
      { reasoning_details: [{ ...detail("foreign"), format: "anthropic-claude-v1" }] },
      { reasoning_details: [{ ...detail("extra"), data: "unknown" }] },
      { reasoning_details: details, reasoning_opaque: "opaque" },
      { reasoning_details: details, reasoning_content: "different" },
    ].map((fields) => ({ role: "assistant", tool_calls: [{ id: "call" }], ...fields }));
    const body = { messages };
    expect(applyAttemptReasoningReplay(body, chat, selector)).toBe(body);
  });

  it("does not infer capabilities from the model name or change other endpoints", () => {
    const body = { messages: [{ role: "assistant", reasoning_details: details }] };
    for (const pin of [undefined, "malformed", deepSeekModelPath(model, { url: "http://localhost" }),
      deepSeekModelPath(model, { url: "https://openrouter.ai/api/v1", endpoint: "deepseek" }),
      deepSeekModelPath(model, { url: "https://api.deepseek.com" }),
      deepSeekModelPath(model, { url: "https://opencode.ai.example/inference/openai/v1" }),
      deepSeekModelPath("some-other-model", { url })]) {
      expect(applyAttemptReasoningReplay(body, chat, pin)).toBe(body);
    }
    expect(applyAttemptReasoningReplay(body, "/v1/responses", selector)).toBe(body);
  });
});

describe("native DeepSeek reasoning replay", () => {
  const native = (url: string) => deepSeekModelPath("deepseek-v4.1-flash", { url });
  const thinking = { model: "deepseek-v4.1-flash", reasoning_effort: "high" };
  const nativeAdapt = (messages: unknown[], extra: Record<string, unknown> = thinking) =>
    applyAttemptReasoningReplay({ ...extra, messages }, chat, native("https://api.deepseek.com"));

  it("converts unsigned details and backfills tool-call turns when thinking is on", () => {
    const toolCall = Object.freeze({ role: "assistant", content: null,
      tool_calls: Object.freeze([{ id: "call" }]) });
    const fromDetails = { role: "assistant", content: "answer", reasoning_details: Object.freeze(details) };
    const nativeTurn = { role: "assistant", content: null, reasoning_content: "native" };
    const user = { role: "user", content: "next" };
    const messages = [user, toolCall, fromDetails, nativeTurn];

    for (const selector of [
      native("https://api.deepseek.com"),
      native("https://api.deepseek.com/v1"),
      native("https://api.deepseek.com/v1/"),
      // Older nodes still carry a provider-id; it is tolerated, not required.
      "url=https%3A%2F%2Fapi.deepseek.com&provider-id=5&model-id=deepseek-v4.1-flash",
    ]) {
      expect(applyAttemptReasoningReplay({ ...thinking, messages }, chat, selector)).toEqual({
        ...thinking,
        messages: [
          user,
          { ...toolCall, reasoning_content: "" },
          { role: "assistant", content: "answer", reasoning_content: "first second" },
          nativeTurn,
        ],
      });
    }
    // The retry input is untouched.
    expect(toolCall).not.toHaveProperty("reasoning_content");
    expect(fromDetails.reasoning_details).toEqual(details);
  });

  it("treats thinking.enabled as thinking and an explicit opt-out as non-thinking", () => {
    const body = (extra: Record<string, unknown>) => ({
      ...extra,
      messages: [{ role: "assistant", content: null, tool_calls: [{ id: "call" }] }],
    });
    expect(nativeAdapt(body({ thinking: { type: "enabled" } }).messages,
      { thinking: { type: "enabled" } })).toEqual({
      thinking: { type: "enabled" },
      messages: [{ role: "assistant", content: null, tool_calls: [{ id: "call" }], reasoning_content: "" }],
    });
    for (const extra of [
      { thinking: { type: "disabled" }, reasoning_effort: "high" },
      { thinking: false, reasoning_effort: "high" },
      { enable_thinking: false, reasoning_effort: "high" },
      { reasoning_effort: "none" },
      { reasoning_effort: " NONE " },
      { reasoning: { effort: "none" } },
      {},
    ]) {
      const wire = body(extra);
      expect(applyAttemptReasoningReplay(wire, chat, native("https://api.deepseek.com"))).toBe(wire);
    }
  });

  it("never flattens signed, encrypted or opaque replay", () => {
    const toolCall = { role: "assistant", content: null, tool_calls: [{ id: "call" }] };
    const signed = { ...toolCall, reasoning_details: [{ ...detail("signed"), signature: "sig" }] };
    const encrypted = { ...toolCall, reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }] };
    const opaque = { ...toolCall, reasoning_opaque: "opaque" };
    const ordinary = { role: "assistant", content: "plain answer",
      reasoning_details: [{ ...detail("signed"), signature: "sig" }] };
    expect(nativeAdapt([signed, encrypted, opaque, ordinary])).toEqual({ ...thinking, messages: [
      { ...signed, reasoning_content: "" },
      { ...encrypted, reasoning_content: "" },
      { ...opaque, reasoning_content: "" },
      ordinary,
    ] });
  });

  it("matches only the native route, not a lookalike or OpenRouter", () => {
    const messages = [{ role: "assistant", content: null, tool_calls: [{ id: "call" }] }];
    const wire = { ...thinking, messages };
    for (const selector of [
      deepSeekModelPath("deepseek-v4.1-flash", { url: "https://openrouter.ai/api/v1", endpoint: "deepseek" }),
      deepSeekModelPath("deepseek-v4.1-flash", { url: "https://api.deepseek.com.example" }),
      deepSeekModelPath("deepseek-v4.1-flash", { url: "http://api.deepseek.com" }),
      deepSeekModelPath("deepseek-v4.1-flash", { url: "https://api.deepseek.com/v2" }),
      deepSeekModelPath("deepseek-v4.1-flash", { url: "http://localhost:8080" }),
      deepSeekModelPath("deepseek-v4.1-flash", { url: "https://opencode.ai/inference/openai/v1" }),
      "malformed",
      undefined,
    ]) {
      expect(applyAttemptReasoningReplay(wire, chat, selector)).toBe(wire);
    }
    expect(applyAttemptReasoningReplay(wire, "/v1/responses", native("https://api.deepseek.com"))).toBe(wire);
  });
});
