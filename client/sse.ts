import { Transform } from "stream";
import { StringDecoder } from "string_decoder";
import { extractUsageFromSSEJson, type UsageTrackingData } from "./usage";

/** Match the MIME essence; parameters, case and surrounding whitespace are immaterial. */
export const isEventStreamContentType = (value: string | null): boolean =>
  value?.split(";", 1)[0].trim().toLowerCase() === "text/event-stream";

type TokenUsageEvent = {
  type?: string;
  usage?: Record<string, unknown>;
  message?: { usage?: Record<string, unknown> };
};

/**
 * Merge previously captured usage with a newly seen usage payload, preferring
 * non-zero fields from the new payload, except explicit cost (where zero is valid).
 */
function mergeUsage(
  previous: UsageTrackingData | null,
  next: UsageTrackingData,
  event: TokenUsageEvent
): UsageTrackingData {
  if (!previous) return next;
  const pickNum = (
    n: number | undefined,
    p: number | undefined
  ): number | undefined => (typeof n === "number" && n > 0 ? n : p ?? n);
  const reportedSatsCost = next.reportedSatsCost ?? previous.reportedSatsCost;
  const rawUsage = event.usage ?? event.message?.usage;
  // A delta can repeat cache counts without reporting fresh input again.
  const hasPrompt =
    event.type !== "message_delta" ||
    rawUsage?.input_tokens != null ||
    rawUsage?.prompt_tokens != null;
  const promptTokens =
    hasPrompt && next.promptTokens > 0 ? next.promptTokens : previous.promptTokens;
  const completionTokens = next.completionTokens > 0
    ? next.completionTokens
    : previous.completionTokens;
  const countsChanged = promptTokens !== previous.promptTokens ||
    completionTokens !== previous.completionTokens;
  // A missing total was synthesized from this event alone. Recompute it from
  // the merged counts, but leave an explicit total alone on a cost-only update.
  const totalTokens = rawUsage?.total_tokens != null
    ? next.totalTokens
    : countsChanged ? promptTokens + completionTokens : previous.totalTokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cost: next.cost > 0 ? next.cost : previous.cost,
    satsCost: reportedSatsCost ??
      (next.satsCost > 0 ? next.satsCost : previous.satsCost),
    ...(reportedSatsCost !== undefined ? { reportedSatsCost } : {}),
    provider: next.provider ?? previous.provider,
    baseMsats: pickNum(next.baseMsats, previous.baseMsats),
    inputMsats: pickNum(next.inputMsats, previous.inputMsats),
    outputMsats: pickNum(next.outputMsats, previous.outputMsats),
    totalMsats: next.reportedSatsCost !== undefined
      ? next.totalMsats
      : previous.totalMsats,
    totalUsd: pickNum(next.totalUsd, previous.totalUsd),
    cacheReadInputTokens: pickNum(
      next.cacheReadInputTokens,
      previous.cacheReadInputTokens
    ),
    cacheCreationInputTokens: pickNum(
      next.cacheCreationInputTokens,
      previous.cacheCreationInputTokens
    ),
    cacheReadMsats: pickNum(next.cacheReadMsats, previous.cacheReadMsats),
    cacheCreationMsats: pickNum(
      next.cacheCreationMsats,
      previous.cacheCreationMsats
    ),
    remainingBalanceMsats: pickNum(
      next.remainingBalanceMsats,
      previous.remainingBalanceMsats
    ),
  };
}

function hasUsageChanged(
  previous: UsageTrackingData | null,
  next: UsageTrackingData
): boolean {
  if (!previous) return true;
  return (
    previous.promptTokens !== next.promptTokens ||
    previous.completionTokens !== next.completionTokens ||
    previous.totalTokens !== next.totalTokens ||
    previous.cost !== next.cost ||
    previous.satsCost !== next.satsCost ||
    previous.reportedSatsCost !== next.reportedSatsCost ||
    previous.provider !== next.provider ||
    previous.totalMsats !== next.totalMsats ||
    previous.cacheReadInputTokens !== next.cacheReadInputTokens ||
    previous.cacheCreationInputTokens !== next.cacheCreationInputTokens ||
    previous.cacheReadMsats !== next.cacheReadMsats ||
    previous.cacheCreationMsats !== next.cacheCreationMsats ||
    previous.remainingBalanceMsats !== next.remainingBalanceMsats
  );
}

/**
 * Inspect a Web `ReadableStream<Uint8Array>` of SSE bytes for `usage` and
 * response `id` fields without touching the bytes that are delivered to the
 * real client. This is meant to be called on one branch of a `body.tee()`.
 *
 * The inspector reads the stream to completion (or errors out), decoding
 * UTF-8 across chunk boundaries, splitting on SSE event terminators
 * (`\r?\n\r?\n`), parsing each `data:` payload as JSON, and invoking the
 * provided callbacks when usage / response id become known.
 *
 * The returned Promise resolves with the final captured values once the
 * stream ends (or is cancelled / errors out).
 */
export async function inspectSSEWebStream(
  stream: ReadableStream<Uint8Array>,
  onUsage: (usage: UsageTrackingData) => void,
  onResponseId?: (responseId: string) => void,
  options?: {
    /** Stop inspection when the caller cancels its branch of the stream. */
    signal?: AbortSignal;
    /** Safe notification only; never exposes/stores the raw upstream error. */
    onErrorEnvelope?: () => void;
    /** Called with each raw chunk read from the tee'd inspection branch. */
    onRawChunk?: (chunk: Uint8Array, sequence: number, text: string) => void | Promise<void>;
  }
): Promise<{
  capturedUsage?: UsageTrackingData;
  capturedResponseId?: string;
}> {
  const reader = stream.getReader();
  const stop = () => { void reader.cancel(options?.signal?.reason).catch(() => {}); };
  if (options?.signal?.aborted) stop();
  else options?.signal?.addEventListener("abort", stop, { once: true });
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let capturedUsage: UsageTrackingData | null = null;
  let capturedResponseId: string | undefined;
  let responseIdCaptured = false;
  let rawChunkSequence = 0;

  const inspectDataPayload = (jsonText: string): void => {
    const trimmed = jsonText.trim();
    if (!trimmed || trimmed === "[DONE]") {
      return;
    }
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      return;
    }

    try {
      const data = JSON.parse(trimmed) as any;
      if (data?.error || data?.type === "error" || data?.type === "response.failed" || data?.response?.error) options?.onErrorEnvelope?.();

      // Keep inspecting after complete usage: a later cost event can correct it,
      // including an explicitly free (zero-cost) final result.
      if (!responseIdCaptured) {
        const responseId = data?.response?.id ?? data?.message?.id ?? data?.id;
        if (typeof responseId === "string" && responseId.trim().length > 0) {
          capturedResponseId = responseId.trim();
          onResponseId?.(capturedResponseId);
          responseIdCaptured = true;
        }
      }

      const usage = extractUsageFromSSEJson(data);
      if (usage) {
        const merged = mergeUsage(capturedUsage, usage, data);
        if (hasUsageChanged(capturedUsage, merged)) {
          capturedUsage = merged;
          onUsage(merged);
        }
      }
    } catch {
      // Swallow parse errors — inspection is best-effort.
    }
  };

  const inspectEventBlock = (eventBlock: string): void => {
    const lines = eventBlock.split(/\r?\n/);
    const dataParts: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
        dataParts.push(value);
      }
    }

    if (dataParts.length === 0) return;
    inspectDataPayload(dataParts.join("\n"));
  };

  const drainBufferedEvents = (): void => {
    const terminator = /\r?\n\r?\n/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = terminator.exec(buffer)) !== null) {
      const block = buffer.slice(lastIndex, match.index);
      lastIndex = match.index + match[0].length;
      if (block.length > 0) inspectEventBlock(block);
    }
    if (lastIndex > 0) buffer = buffer.slice(lastIndex);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const text = decoder.decode(value, { stream: true });
        void options?.onRawChunk?.(value, rawChunkSequence++, text);
        buffer += text;
        drainBufferedEvents();
      }
    }
    buffer += decoder.decode();
    drainBufferedEvents();
    if (buffer.length > 0) {
      const tail = buffer.replace(/\r?\n+$/, "");
      if (tail.length > 0) inspectEventBlock(tail);
      buffer = "";
    }
  } catch {
    // Swallow — inspection is best-effort. The client branch is independent.
  } finally {
    options?.signal?.removeEventListener("abort", stop);
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  return {
    capturedUsage: capturedUsage ?? undefined,
    capturedResponseId,
  };
}

/**
 * SSE parser transform that preserves the original byte stream.
 *
 * Incoming chunks are forwarded downstream unchanged so chunk boundaries and
 * timing remain identical to the upstream source. In parallel, a streaming text
 * decoder buffers just enough data to detect complete SSE event blocks for
 * usage/responseId inspection.
 *
 * This means:
 *   - The client sees the original stream bytes without parser-induced
 *     re-chunking.
 *   - Multi-line events (multiple `data:` lines, plus `event:`/`id:`/`retry:`
 *     fields) are still parsed correctly for inspection.
 *   - Chunks that contain multiple events, or events split across chunks, are
 *     handled correctly without merging or losing packets.
 *   - UTF-8 split across chunk boundaries is decoded safely.
 */
export function createSSEParserTransform(
  onUsage: (usage: UsageTrackingData) => void,
  onResponseId?: (responseId: string) => void
): Transform {
  let buffer = "";
  const decoder = new StringDecoder("utf8");
  let capturedUsage: UsageTrackingData | null = null;
  let responseIdCaptured = false;

  const inspectDataPayload = (jsonText: string): void => {
    const trimmed = jsonText.trim();
    if (!trimmed || trimmed === "[DONE]") {
      return;
    }
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      return;
    }

    try {
      const data = JSON.parse(trimmed) as any;

      // Keep inspecting after complete usage: a later cost event can correct it,
      // including an explicitly free (zero-cost) final result.
      if (!responseIdCaptured) {
        const responseId = data?.response?.id ?? data?.message?.id ?? data?.id;
        if (typeof responseId === "string" && responseId.trim().length > 0) {
          onResponseId?.(responseId.trim());
          responseIdCaptured = true;
        }
      }

      const usage = extractUsageFromSSEJson(data);
      if (usage) {
        const mergedUsage = mergeUsage(capturedUsage, usage, data);
        if (hasUsageChanged(capturedUsage, mergedUsage)) {
          capturedUsage = mergedUsage;
          onUsage(mergedUsage);
        }
      }
    } catch {
      // Swallow parse errors — inspection is best-effort.
    }
  };

  /**
   * Parse a single SSE event block and invoke usage/id inspection on any
   * `data:` fields. Per the SSE spec, multiple `data:` lines within one
   * event are concatenated with `\n` to form the payload.
   */
  const inspectEventBlock = (eventBlock: string): void => {
    const lines = eventBlock.split(/\r?\n/);
    const dataParts: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      // SSE fields are of the form `field: value` or `field:value`.
      // We only care about `data:` for inspection purposes.
      if (line.startsWith("data:")) {
        const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
        dataParts.push(value);
      }
    }

    if (dataParts.length === 0) return;
    const payload = dataParts.join("\n");
    inspectDataPayload(payload);
  };

  const processBufferedEvents = (): void => {
    // Events are terminated by a blank line: either \n\n or \r\n\r\n.
    // Scan the decoded text buffer for complete events and inspect them.
    const terminator = /\r?\n\r?\n/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = terminator.exec(buffer)) !== null) {
      const block = buffer.slice(lastIndex, match.index);
      lastIndex = match.index + match[0].length;
      if (block.length > 0) {
        inspectEventBlock(block);
      }
    }

    if (lastIndex > 0) {
      buffer = buffer.slice(lastIndex);
    }
  };

  return new Transform({
    transform(chunk, _encoding, callback) {
      this.push(chunk);
      buffer += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      processBufferedEvents();
      callback();
    },
    flush(callback) {
      buffer += decoder.end();
      processBufferedEvents();

      // Inspect any remaining buffered content as a final event block. Upstreams
      // that close without a trailing blank line can still contain a final event.
      if (buffer.length > 0) {
        const tail = buffer.replace(/\r?\n+$/, "");
        if (tail.length > 0) {
          inspectEventBlock(tail);
        }
        buffer = "";
      }
      callback();
    },
  });
}
