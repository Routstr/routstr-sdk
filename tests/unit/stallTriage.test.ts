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
import { ambientProviderFetch, PROVIDER_SUBMITTED } from "../../client/ProviderFetch";

const NODE = "https://node.example/";
const OTHER = "https://other.example/";
const OTHER_TWO = "https://other-two.example/";

type Mode = "ok" | "fail" | "hang" | "error-status";

function fetchBehaviour(byOrigin: Record<string, Mode>) {
  const calls: string[] = [];
  const inits: RequestInit[] = [];
  const fetchImpl: ProbeFetch = (input, init) => {
    calls.push(input);
    inits.push(init);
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
  return { fetchImpl, calls, inits };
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

  it("attributes to the caller's own connectivity when independent origins are unreachable too", async () => {
    const { fetchImpl } = fetchBehaviour({
      "https://node.example": "fail",
      "https://other.example": "fail",
      "https://other-two.example": "fail",
    });
    await expect(
      diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [OTHER, OTHER_TWO], fetchImpl })
    ).resolves.toBe("local");
  });

  it("does not call it local on a single failed independent origin", async () => {
    const { fetchImpl } = fetchBehaviour({
      "https://node.example": "fail",
      "https://other.example": "fail",
    });
    await expect(
      diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [OTHER], fetchImpl })
    ).resolves.toBe("unknown");
  });

  it("makes cache-bypassing, same-origin-only requests", async () => {
    const { fetchImpl, inits } = fetchBehaviour({ "https://node.example": "ok" });
    await diagnoseNoHeadersStall({ baseUrl: NODE, otherBaseUrls: [OTHER], fetchImpl });
    expect(inits[0]).toMatchObject({
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "manual",
    });
  });

  it("returns route without waiting for a slow sibling probe", async () => {
    const { fetchImpl, calls } = fetchBehaviour({
      "https://node.example": "ok",
      "https://other.example": "hang",
    });
    const started = Date.now();
    await expect(
      diagnoseNoHeadersStall({
        baseUrl: NODE,
        otherBaseUrls: [OTHER],
        timeoutMs: 5_000,
        fetchImpl,
      })
    ).resolves.toBe("route");
    expect(Date.now() - started).toBeLessThan(500);
    // Both probes launched in parallel; the slow one was cancelled.
    expect(calls).toHaveLength(2);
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

  it("uses either of the independent candidates as proof of connectivity", async () => {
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
    // Probes at most three candidates (plus the failing node).
    expect(calls).toHaveLength(4);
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

describe("PROVIDER_SUBMITTED notifier", () => {
  it("ambientProviderFetch notifies before dispatch and skips an already-aborted signal", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const providerFetch = ambientProviderFetch(NODE);
      const notify = vi.fn();
      await providerFetch(`${NODE}v1/chat/completions`, {
        method: "POST",
        body: "{}",
        signal: new AbortController().signal,
        [PROVIDER_SUBMITTED]: notify,
      } as RequestInit);
      expect(notify).toHaveBeenCalledTimes(1);

      const aborted = new AbortController();
      aborted.abort();
      const abortedNotify = vi.fn();
      await providerFetch(`${NODE}v1/chat/completions`, {
        method: "POST",
        body: "{}",
        signal: aborted.signal,
        [PROVIDER_SUBMITTED]: abortedNotify,
      } as RequestInit);
      // The deadline already ended this attempt before dispatch: nothing was
      // sent, so no submission timestamp may be recorded.
      expect(abortedNotify).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
