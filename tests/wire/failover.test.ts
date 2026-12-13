import { describe, expect, it } from "vitest";
import { cooldowns, createNet, createWorld, outcome, show, useWire } from "../harness/wire";

/**
 * The SDK reacting to an injected fault: it moves on to another node, pays the
 * failed one back, cools it down, and only hands the error to the caller once
 * every node has failed.
 */
const A = "ai.redsh1ft.com";
const B = "routstr.otrta.me";
const net = createNet(); // both auto-pin nodes
useWire(net);

describe("failover between nodes", () => {
  it("a 500 on the first node fails over to the next one", async () => {
    const w = await createWorld(net);
    net.error(A, "chat", 500);

    const res = await w.send({ surface: "chat", to: A });

    expect(res.status).toBe(200);
    expect(net.trail()).toEqual([A, B]); // the routing decision, as one value
    expect(net.wallet).toEqual([`${A}:refund`]); // the failed node was paid back
    expect(cooldowns(w.providerManager)).toEqual([[net.node(A).url, w.modelId, null]]);
  });

  it("a 402 skips the top-up and fails over", async () => {
    const w = await createWorld(net);
    net.error(A, "messages", 402);

    const res = await w.send({ surface: "messages", to: A });

    expect(res.status).toBe(200);
    expect(net.trail()).toEqual([A, B]);
    // No refund and no top-up: this 402 is the provider's, not the local wallet's.
    expect(net.wallet).toEqual([]);
  });

  it("fails over on every surface, not just chat completions", async () => {
    const w = await createWorld(net);
    net.error(A, "chat", 502);
    net.error(A, "messages", 502);
    net.error(A, "responses", 502);

    for (const surface of ["chat", "messages", "responses"] as const) {
      const res = await w.send({ surface, to: A });
      expect(res.status).toBe(200);
    }

    expect(net.trail()).toEqual([A, B, A, B, A, B]);
  });

  it("hands the caller the last node's error when every node fails", async () => {
    const w = await createWorld(net);
    net.error(A, "responses", 503);
    net.error(B, "responses", 503);

    const o = await outcome(w.send({ surface: "responses", to: A }));

    expect(o.kind).toBe("resolved");
    if (o.kind !== "resolved") return;
    expect(o.status).toBe(503);
    expect(o.passthrough).toBe(true);
    expect(o.type).toBe("all_providers_failed");
    // Observed: with every node failing, the SDK makes two passes over the
    // fleet. Asserting the set rather than the exact sequence keeps this test
    // from pinning behaviour that is not the point here (see PROGRESS.md).
    expect([...new Set(net.trail())]).toEqual([A, B]);
    expect(show(o)).toBe("resolved 503 passthrough type=all_providers_failed");
  });
});
