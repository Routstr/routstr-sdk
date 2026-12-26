import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dechunkDisclosure, extractUsageDisclosure, usageEventFromDisclosure } from "../../client/confidential/suffix";

/**
 * The framing "1.1" usage window R is disclosed to the node in plaintext: it
 * must hold the usage event's line and `[DONE]` and nothing of an earlier
 * event, however the provider (or a CDN in front of it) chunks the body.
 * Shared vectors: crypto/conformance/usage-window-vectors.json (the sidecar
 * validates every window in them).
 */
const vectors = JSON.parse(readFileSync(new URL("./fixtures/usage-window-vectors.json", import.meta.url), "utf8")) as {
  cases: { name: string; response: string; r: string | null }[];
};

const enc = new TextEncoder();
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const done = "data: [DONE]\n\n";

describe("usage disclosure window (shared vectors)", () => {
  for (const c of vectors.cases) {
    it(c.name, () => {
      const r = extractUsageDisclosure(enc.encode(c.response));
      expect(r === null ? null : dec(r)).toBe(c.r);
      if (r) expect(usageEventFromDisclosure(r)?.usage.completion_tokens).toBe(5);
    });
  }
});

describe("usage disclosure window (re-chunked streams)", () => {
  const usage =
    '{"id":"c","object":"chat.completion.chunk","created":1,"model":"m","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}';
  const events: string[] = [];
  for (let i = 0; i < 39; i++) {
    events.push(`data: {"model":"m","choices":[{"index":0,"delta":{"content":"SECRET_${i}_${"x".repeat((i * 37) % 90)}"}}]}\n\n`);
  }
  events.push(`data: ${usage}\n\n`);
  const data = events.join("") + done;
  const u = data.length - done.length - events[events.length - 1]!.length;

  const rechunk = (size: number, first: number): string[] => {
    const parts: string[] = [];
    let off = 0;
    if (first > 0) {
      parts.push(data.slice(0, first));
      off = first;
    }
    for (; off < data.length; off += size) parts.push(data.slice(off, off + size));
    return parts;
  };
  const body = (parts: string[]) => parts.map((p) => `${p.length.toString(16)}\r\n${p}\r\n`).join("") + "0\r\n\r\n";
  const head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n";

  it("no window holds an earlier event; only a boundary inside `data: ` leaves none", () => {
    let good = 0;
    let none = 0;
    for (const size of [64, 256, 1024, 4096]) {
      for (let first = 0; first < size; first++) {
        const parts = rechunk(size, first);
        // Where the chunk boundaries fall in the data.
        const bounds = new Set<number>();
        let acc = 0;
        for (const p of parts) bounds.add((acc += p.length));
        const splitsPrefix = !bounds.has(u) && [1, 2, 3, 4, 5].some((k) => bounds.has(u + k));
        const r = extractUsageDisclosure(enc.encode(head + body(parts)));
        const where = `size ${size}, first chunk ${first}`;
        if (splitsPrefix) {
          expect(r, where).toBeNull();
          none++;
          continue;
        }
        expect(r, where).not.toBeNull();
        expect(dec(dechunkDisclosure(r!)!), where).toBe(`data: ${usage}\n\n${done}`);
        expect(dec(r!), where).not.toContain("SECRET");
        good++;
      }
    }
    expect(good + none).toBe(64 + 256 + 1024 + 4096);
    expect(none).toBeGreaterThan(0);
  });
});
