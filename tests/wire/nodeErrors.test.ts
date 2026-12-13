import { describe, expect, it } from "vitest";
import { autoNodes, createNet, createWorld, reply, useWire } from "../harness/wire";

/**
 * The headline use case: "make node X return <code> on <surface>".
 *
 * The net has a single node, so there is nowhere to fail over to and whatever
 * the node returns is surfaced to the caller, possibly in an aggregate error
 * envelope. Each case asserts three things: the SDK saw the fault, the harness
 * routed the request to
 * the surface it claims to mock, and the SDK actually reacted to the error.
 */
const NODE = "ai.redsh1ft.com"; // https://ai.redsh1ft.com/
const net = createNet({ nodes: autoNodes(1) });
useWire(net);

const cases = [
  // The SDK injects `stream: false` for the OpenAI surfaces but not for the
  // Anthropic one (reviewed plan S1-S3).
  { surface: "chat" as const, path: "/v1/chat/completions", stream: false },
  { surface: "messages" as const, path: "/v1/messages", stream: undefined },
  { surface: "responses" as const, path: "/v1/responses", stream: false },
];

describe("injecting an error on a node, per surface", () => {
  it.each(cases)("$surface: a 500 from $path reaches the caller", async ({ surface, path, stream }) => {
    const w = await createWorld(net);
    net.error(NODE, surface, 500);

    const res = await w.send({ surface, to: NODE });

    // The error the node returned is what the caller gets, verbatim.
    expect(res.status).toBe(500);
    expect((res as { passthrough?: boolean }).passthrough).toBe(true);

    // The request went to the node and the surface we mocked, and nowhere else.
    expect(net.trail()).toEqual([NODE]);
    expect(net.hops).toHaveLength(1);
    expect(net.hops[0].path).toBe(path);
    expect(net.hops[0].stream).toBe(stream);

    // And the SDK reacted to it rather than passing it through untouched: with
    // an api key configured it tried to pay the provider back.
    expect(net.wallet).toEqual([`${NODE}:refund`]);
  });

  it("messages: a 402 is surfaced to the caller instead of a completion", async () => {
    const w = await createWorld(net);
    net.error(NODE, "messages", 402);

    const res = await w.send({ surface: "messages", to: NODE });

    // Ordinary provider failures resolve to a diagnostic envelope at exhaustion;
    // the original 402 remains visible without treating it as a wallet shortfall.
    expect(res.status).toBe(502);
    expect((res as { passthrough?: boolean }).passthrough).toBe(true);
    expect(await res.json()).toMatchObject({
      error: {
        type: "all_providers_failed",
        errors: [{ status: 402, type: "upstream_error", providers: [net.node(NODE).url] }],
      },
    });
    expect(net.trail()).toEqual([NODE]);
    // A provider 402 (as opposed to routstr-core's wallet 402) is neither
    // refunded nor topped up — the SDK just gives up on the node.
    expect(net.wallet).toEqual([]);
    expect(net.infos).toEqual([]);
  });

  it("faults only apply to the surface they were declared for", async () => {
    const w = await createWorld(net);
    net.error(NODE, "messages", 402);

    const chat = await w.send({ surface: "chat", to: NODE });
    const messages = await w.send({ surface: "messages", to: NODE });

    expect(chat.status).toBe(200);
    expect(messages.status).toBe(502);
    expect(await messages.json()).toMatchObject({
      error: { type: "all_providers_failed", errors: [{ status: 402, type: "upstream_error" }] },
    });
    expect(net.trail()).toEqual([NODE, NODE]);
  });

  it("a rule's `times` sequences two different replies from one node", async () => {
    const w = await createWorld(net);
    // Explicit rule (not the shorthand): reject once, then let the node answer.
    // 400 is used because it is the one status class that does not cool the
    // node down, so the second request is allowed to reach it again.
    net.on({ node: NODE, surface: "responses", times: 1, reply: reply.status(400) });

    const first = await w.send({ surface: "responses", to: NODE });
    expect(first.status).toBe(400);

    const second = await w.send({ surface: "responses", to: NODE });
    expect(second.status).toBe(200);
    expect(net.trail()).toEqual([NODE, NODE]);
  });
});
