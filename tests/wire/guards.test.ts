import { expect, it } from "vitest";
import { autoNodes, createNet, createWorld } from "../harness/wire";

/**
 * The harness's two safety properties, exercised deliberately. This file wires
 * the lifecycle by hand (instead of `useWire`) precisely because these tests
 * trigger the conditions the guards exist to catch.
 */
const A = "ai.redsh1ft.com";

/**
 * Wait for the leak recorder: the `request:unhandled` event is delivered after
 * the fetch rejects, so it is not there yet on the next line.
 */
async function settle(net: { unhandled: string[]; leaked(): string[] }) {
  for (let i = 0; i < 50 && net.unhandled.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return net.leaked();
}

it("a request no handler claims fails loudly instead of escaping to the network", async () => {
  const net = createNet({ nodes: autoNodes(1) });
  net.listen();
  try {
    // If `onUnhandledFrame` were misspelled (the v2 `onUnhandledRequest` name is
    // silently ignored), this would hit the real network instead of failing.
    const error = (await fetch("https://nope.example/health").catch((e) => e)) as TypeError & { cause?: Error };

    expect(error).toBeInstanceOf(TypeError);
    expect(String(error.cause?.message ?? "")).toContain("Cannot bypass a request");

    // And it is recorded, which is what `useWire` asserts on in afterEach.
    expect(await settle(net)).toEqual(["GET https://nope.example/health"]);
  } finally {
    net.server.close();
  }
});

it("a mock that throws is recorded, not silently turned into a 500", async () => {
  const net = createNet();
  net.listen();
  try {
    const w = await createWorld(net);
    // A body that cannot be serialised: the handler throws instead of replying.
    const bomb = {
      toJSON() {
        throw new Error("harness-boom");
      },
    };
    net.on({ node: A, surface: "chat", reply: { kind: "json", status: 200, body: bomb } });

    const res = await w.send({ surface: "chat", to: A });

    // This is the trap: MSW answers 500, the SDK reads that as a node failure and
    // fails over, so without the guard a broken mock would look like a pass.
    expect(res.status).toBe(200);
    expect(net.trail()).toEqual([A, "routstr.otrta.me"]);

    const errors = net.takeHandlerErrors();
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain("harness-boom");
  } finally {
    net.server.close();
  }
});
