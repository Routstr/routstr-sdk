/**
 * Triage for a request that returned no response headers: deciding between
 * the caller's connectivity, the node host, and the model route decides both
 * the cooldown scope and whether failing over is worth anything.
 */

import { describe, expect, it, vi } from "vitest";
import {
  diagnoseNoHeadersStall,
  type ProbeFetch,
} from "../../client/stallTriage";

const NODE = "https://node.example/";
const OTHER = "https://other.example/";
const OTHER_TWO = "https://other-two.example/";

type Mode = "ok" | "fail" | "hang" | "error-status";

function fetchBehaviour(byOrigin: Record<string, Mode>) {
  const calls: string[] = [];
  const fetchImpl: ProbeFetch = (input, init) => {
    calls.push(input);
    const origin = new URL(input).origin;
    const mode = byOrigin[origin] ?? "fail";
    if (mode === "ok") return Promise.resolve(new Response("{}", { status: 200 }));
    if (mode === "error-status") return Promise.resolve(new Response("nope", { status: 503 }));
    if (mode === "hang") {
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError"))
        );
      });
    }
    return Promise.reject(new TypeError("fetch failed"));
  };
  return { fetchImpl, calls };
}

describe("diagnoseNoHeadersStall", () => {
  it("attributes the stall to the model route when the node control endpoint answers", async () => {
    const { fetchImpl } = fetchBehaviour({ "https://node.example": "ok" });
    await expect(
      diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [OTHER], fetchImpl })
    ).resolves.toBe("route");
  });

  it("counts any HTTP status as the node's HTTP stack being alive", async () => {
    const { fetchImpl } = fetchBehaviour({ "https://node.example": "error-status" });
    await expect(
      diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [OTHER], fetchImpl })
    ).resolves.toBe("route");
  });

  it("attributes to the node when the internet reaches another node but not this one", async () => {
    const { fetchImpl } = fetchBehaviour({
      "https://node.example": "fail",
      "https://other.example": "ok",
    });
    await expect(
      diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [OTHER], fetchImpl })
    ).resolves.toBe("node");
  });

  it("attributes to the caller's own connectivity when no origin is reachable", async () => {
    const { fetchImpl } = fetchBehaviour({
      "https://node.example": "fail",
      "https://other.example": "fail",
    });
    await expect(
      diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [OTHER], fetchImpl })
    ).resolves.toBe("local");
  });

  it("treats a hung control probe as unreachable within the timeout", async () => {
    const { fetchImpl } = fetchBehaviour({
      "https://node.example": "hang",
      "https://other.example": "ok",
    });
    await expect(
      diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [OTHER], timeoutMs: 20, fetchImpl })
    ).resolves.toBe("node");
  });

  it("returns unknown when the node is unreachable and there is no independent origin", async () => {
    const { fetchImpl } = fetchBehaviour({ "https://node.example": "fail" });
    await expect(
      diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [], fetchImpl })
    ).resolves.toBe("unknown");
  });

  it("uses either of two independent candidates as proof of connectivity", async () => {
    const { fetchImpl, calls } = fetchBehaviour({
      "https://node.example": "fail",
      "https://other.example": "fail",
      "https://other-two.example": "ok",
    });
    await expect(
      diagnoseNoHeadersStall({
        baseUrl: NODE,
        otherBaseUrls: [OTHER, OTHER_TWO, "https://third.example/"],
        fetchImpl,
      })
    ).resolves.toBe("node");
    // Probes at most two candidates (plus the failing node), all in parallel.
    expect(calls).toHaveLength(3);
  });

  it("does not compare a clearnet node with an onion origin", async () => {
    const { fetchImpl, calls } = fetchBehaviour({
      "https://node.example": "fail",
      "http://other.onion": "ok",
    });
    await expect(
      diagnoseNoHeadersStall({
        baseUrl: NODE,
        otherBaseUrls: ["http://other.onion/"],
        fetchImpl,
      })
    ).resolves.toBe("unknown");
    expect(calls).toHaveLength(1);
  });

  it("short-circuits to local when the runtime already knows it is offline", async () => {
    const fetchSpy = vi.fn();
    const fetchImpl: ProbeFetch = (input, init) => {
      fetchSpy(input, init);
      return Promise.resolve(new Response("{}"));
    };
    await expect(
      diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [OTHER], offline: true, fetchImpl })
    ).resolves.toBe("local");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
