/**
 * Minimal MSW wire harness for the SDK.
 *
 * It fakes a fleet of routstr nodes (the real auto-pin URLs by default) and lets
 * a test say "make this node return this error on this surface" in one line,
 * then drive a real `RoutstrClient` against it.
 *
 * ```ts
 * import { createNet, createWorld, reply, useWire } from "../harness/wire";
 *
 * const net = createNet();                       // ai.redsh1ft.com + routstr.otrta.me
 * useWire(net);                                  // listen, guards, cleanup
 *
 * const w = await createWorld(net);
 * net.on({ node: "ai.redsh1ft.com", surface: "messages", reply: reply.status(402) });
 * const res = await w.send({ surface: "messages", to: "ai.redsh1ft.com" });
 * net.error("routstr.otrta.me", "chat", 500);    // or the status-only shorthand
 * ```
 *
 * Traps this harness already handles (see the reviewed plan, R1-R11):
 * `onUnhandledFrame` (not the v2 `onUnhandledRequest`, which is ignored), fatal
 * unmocked egress, handler exceptions surfacing as a fake 500, request body
 * capture via `clone()`, and the module-level `/v1/models/paths` cache.
 */
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { clearModelPathsCache } from "../../../utils/modelPaths";
import type { Net } from "./net";

export { createNet, autoNodes, SURFACE_PATH, SURFACES, DEEPSEEK_ROUTES } from "./net";
export type { Net, NetNode, NetOptions, Hop, NodeSpec, Rule, Surface } from "./net";
export { reply, render } from "./replies";
export type { Reply } from "./replies";
export { createWorld, MINT } from "./world";
export type { World, WorldOptions, SendOptions } from "./world";
export { canon, cooldowns, outcome, show } from "./assert";
export type { Outcome } from "./assert";

/**
 * Wire one {@link Net} into a test file's lifecycle:
 *
 * - `beforeAll`: `listen({ onUnhandledFrame: "error" })`, so any request no
 *   handler claims fails loudly instead of escaping to the real network.
 * - `afterEach`: reset rules/recorders, clear the model-path cache, and fail the
 *   test if anything leaked or if a mock handler threw.
 * - `afterAll`: close the server.
 */
export function useWire(net: Net): void {
  beforeAll(() => {
    net.listen();
  });

  afterEach(() => {
    // Consume before asserting: leaving rules behind would cascade into the
    // next test (reviewed plan G2).
    const leaked = net.reset();
    const handlerErrors = net.takeHandlerErrors();
    // `/v1/models/paths` is cached module-level for 10 minutes (R8).
    clearModelPathsCache();
    expect(leaked, `unhandled request(s) reached MSW: ${leaked.join(", ")}`).toEqual([]);
    expect(handlerErrors, "a mock handler threw; check the rule setup").toEqual([]);
  });

  afterAll(() => {
    net.server.close();
  });
}
