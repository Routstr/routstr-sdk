import { HttpResponse } from "msw";

/**
 * What a mocked node answers with. Kept as plain data (not a live `Response`)
 * so a rule table can be declared up front and reused across tests.
 */
export type Reply =
  | { kind: "json"; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: "network" }
  | { kind: "sse"; events: string[] };

/**
 * Reply factories for the shapes a routstr node actually returns.
 *
 * `status` is the one you want for "make node X return <code>": it produces the
 * provider error envelope the SDK inspects (`error.type` / `error.code`).
 */
export const reply = {
  /** 200 with an OpenAI-ish completion body. */
  ok: (body: unknown = { id: "resp-1", choices: [{ message: { role: "assistant", content: "hi" } }] }): Reply => ({
    kind: "json",
    status: 200,
    body,
  }),

  /**
   * Any non-2xx. `type` is what `_handleErrorResponse` keys on (e.g.
   * `upstream_error`, `not_found`, `invalid_model_path`, `insufficient_quota`).
   */
  status: (status: number, type = "upstream_error", message = `HTTP ${status}`, code?: string): Reply => ({
    kind: "json",
    status,
    body: { error: { type, message, ...(code ? { code } : {}) }, request_id: `req-${status}` },
  }),

  /**
   * The routstr-core "local wallet is empty" 402. The SDK treats this one
   * differently from a provider 402: it tops up and retries the same node.
   */
  coreError: (type: string, code: string, status = 402): Reply =>
    reply.status(status, type, `${type}: ${code}`, code),

  /** `HttpResponse.error()` — a connection-level failure, no response at all. */
  network: (): Reply => ({ kind: "network" }),

  /** `text/event-stream` where each event is one `data: <event>` frame. */
  sse: (events: string[]): Reply => ({ kind: "sse", events }),
};

/** Turn a `Reply` into the `Response` the handler should return. */
export function render(rep: Reply): Response {
  if (rep.kind === "network") return HttpResponse.error();
  if (rep.kind === "sse") {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const event of rep.events) controller.enqueue(encoder.encode(`data: ${event}\n\n`));
        controller.close();
      },
    });
    // Never set content-length on a stream: the request hangs (reviewed plan R5).
    return new HttpResponse(body, { headers: { "content-type": "text/event-stream" } });
  }
  return HttpResponse.json(rep.body as Record<string, unknown>, { status: rep.status, headers: rep.headers });
}
