import { createServer } from "node:https";
import { X509Certificate } from "node:crypto";
import type { ServerResponse } from "node:http";
import { TLSSocket } from "node:tls";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBundledEnclavaAppraiser, ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE, enclavaSha256Hex, spkiSha256FromPeerCertificate,
  type EnclavaAppraiseInput } from "../../client/EnclavaAttest";
import { createEnclavaProviderFetch, type EnclavaProviderConfig } from "../../client/NodeEnclavaTransport";
import { getAttestationMetadata } from "../../client/attestationMetadata";
import { createDeadlineHandle } from "../../client/deadlines";
import { ProviderDeadlineError, ProviderPrewriteError } from "../../client/ProviderFetch";
import { ENCLAVA_TEST_TLS_CERT as cert, ENCLAVA_TEST_TLS_KEY as key } from "../fixtures/enclavaTls";

import { nodeTag, enclavaProofBundle, enclavaReleaseContent, enclavaTestPolicy, listingTag, passEnclavaTestAppraisal as pass } from "../fixtures/enclavaAppraisal";

const nodeKey = new Uint8Array(32).fill(1);
const teamKey = new Uint8Array(32).fill(2);
const coordinate = `38421:${getPublicKey(nodeKey)}:test`;
const imageRepository = "ghcr.io/routstr/core";
const digest = `sha256:${"a".repeat(64)}`;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const paid = { method: "POST", headers: { authorization: "Bearer secret" }, body: "private prompt" };

describe("Enclava attested fetch over loopback TLS", () => {
  let server: ReturnType<typeof createServer>;
  let origin: string;
  let connections: TLSSocket[];
  let bytes: Map<TLSSocket, number>;
  let requests: { path: string; headers: Record<string, unknown>; body: string; socket: TLSSocket }[];
  let proofs: { socket: TLSSocket; nonce: string; headers: Record<string, unknown> }[];
  let reply: (res: ServerResponse) => void;
  let replyProof: (res: ServerResponse) => void;
  let proofDigest: string;
  let appraiseHook: ((input: EnclavaAppraiseInput) => ReturnType<typeof pass>) | undefined;

  beforeEach(async () => {
    connections = [];
    requests = [];
    proofs = [];
    bytes = new Map();
    appraiseHook = undefined;
    proofDigest = digest;
    replyProof = res => {
      res.writeHead(200, { "content-type": ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE });
      res.end(enclavaProofBundle(proofDigest, origin));
    };
    reply = res => {
      res.writeHead(200, "provider status", { "x-routstr-request-id": "wallet-id", "bundle_sha256": "untrusted" });
      res.end("provider response");
    };
    server = createServer({ key, cert }, (req, res) => {
      const url = new URL(req.url!, origin);
      const socket = req.socket as TLSSocket;
      if (url.pathname === "/.well-known/confidential/proof-bundle") {
        proofs.push({ socket, nonce: url.searchParams.get("nonce")!, headers: req.headers });
        replyProof(res);
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        requests.push({ path: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString(), socket });
        reply(res);
      });
    });
    server.on("secureConnection", socket => {
      connections.push(socket);
      socket.on("data", data => { bytes.set(socket, (bytes.get(socket) ?? 0) + data.length); });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected server address");
    origin = `https://127.0.0.1:${address.port}`;
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Ambient fetch is forbidden"); }));
  });

  afterEach(async () => {
    for (const socket of connections) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllGlobals();
  });

  function options(imageDigest = digest, signer = teamKey, extras: Record<string, unknown> = {}): EnclavaProviderConfig {
    proofDigest = imageDigest;
    const release = finalizeEvent({ kind: 8428, created_at: 1, tags: [],
      content: enclavaReleaseContent(`${imageRepository}@${imageDigest}`, imageDigest, extras),
    }, signer);
    const announcement = finalizeEvent({ kind: 38421, created_at: 1, content: "", tags: [
      ["d", "test"], ["u", origin], nodeTag(origin), listingTag(origin),
    ] }, nodeKey);
    return { coordinate, origin, imageRepository, releasePubkey: getPublicKey(teamKey), ca: cert,
      appraiser: input => (appraiseHook ?? pass)(input), resolveIdentity: () => ({ announcement, releases: [release] }) };
  }

  it("appraises the exact paid socket before writing and records trusted metadata", async () => {
    const spki = await spkiSha256FromPeerCertificate(new X509Certificate(cert));
    appraiseHook = async input => {
      expect(input.context.observed_channel_spki_sha256).toBe(spki);
      expect(input.context.challenge_nonce).toBe(Buffer.from(proofs[0].nonce, "base64url").toString("hex"));
      expect(input.bundle).toEqual(enclavaProofBundle(digest, origin));
      expect(proofs[0].headers).toMatchObject({ accept: ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE, "accept-encoding": "identity" });
      expect(proofs[0].headers).not.toHaveProperty("authorization");
      // The proof has its own connection, opened before the paid socket.
      expect(proofs[0].socket).toBe(connections[0]);
      return pass(input);
    };
    const config = options();
    const response = await createEnclavaProviderFetch(config)(`${origin}/custom?contains=query`, paid);
    expect(response.status).toBe(200);
    expect(response.statusText).toBe("provider status");
    expect(await response.text()).toBe("provider response");
    expect(requests[0]).toMatchObject({ path: "/custom?contains=query", body: paid.body, headers: paid.headers });
    // The prompt travelled on the second connection, never the proof one.
    expect(requests[0].socket).toBe(connections[1]);
    expect(connections).toHaveLength(2);
    expect(response.headers.get("x-routstr-request-id")).toBe("wallet-id");
    expect(getAttestationMetadata(response)).toEqual({
      channel_spki_sha256: spki, bundle_sha256: await enclavaSha256Hex(enclavaProofBundle(digest, origin)),
      policy_sha256: await enclavaSha256Hex(new TextEncoder().encode(enclavaTestPolicy(digest, origin))),
      release_id: config.resolveIdentity().releases[0]!.id,
      listing_id: config.resolveIdentity().announcement.id,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["FAIL", "INCONCLUSIVE", "mismatch", "missing"])("writes zero paid bytes on %s", async mode => {
    const providerFetch = createEnclavaProviderFetch({ ...options(), appraiser: async input => {
      const appraisal = await pass(input);
      if (mode === "FAIL" || mode === "INCONCLUSIVE") return { ...appraisal, verdict: mode };
      if (mode === "mismatch") appraisal.checks.at(-1)!.observed = "f".repeat(64);
      else appraisal.checks.pop();
      return appraisal;
    } });
    await expect(providerFetch(`${origin}/v1/wallet/topup`, paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
    expect(requests).toHaveLength(0);
    expect(proofs).toHaveLength(1);
  });

  it("checks final origin, policy and release signer before opening TLS", async () => {
    await expect(createEnclavaProviderFetch(options())("https://elsewhere.example/", paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
    // A different origin fails before any connection is opened.
    expect(connections).toHaveLength(0);
    await expect(createEnclavaProviderFetch(options(digest, teamKey, { not_after: 1 }))(`${origin}/v1/wallet/info`))
      .rejects.toMatchObject({ code: "ENCLAVA_POLICY_MISMATCH" });
    // A release from an unpinned signer is not selected at all.
    await expect(createEnclavaProviderFetch(options(digest, nodeKey))(`${origin}/v1/wallet/info`))
      .rejects.toMatchObject({ code: "ENCLAVA_POLICY_MISMATCH", message: expect.stringContaining("No signed kind-8428 release") });
    // The proof fetch reaches TLS to learn the digest, but no paid request does.
    expect(requests).toHaveLength(0);
  });

  it("never reaches TLS with the bundled verifier if the node tuple is missing", async () => {
    const config = options();
    const { announcement: original, releases } = config.resolveIdentity();
    const announcement = finalizeEvent({ ...original, tags: original.tags.filter(t => t[0] !== "enclava-node-v1") }, nodeKey);
    const providerFetch = createEnclavaProviderFetch({ ...config, resolveIdentity: () => ({ announcement, releases }), appraiser: createBundledEnclavaAppraiser() });
    await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({
      code: "ENCLAVA_POLICY_MISMATCH", message: expect.stringContaining("enclava-node-v1"),
    });
    expect(connections).toHaveLength(0);
  });

  it("a descriptor may only select an approved release, never widen trust", async () => {
    const unapproved = `sha256:${"b".repeat(64)}`;
    // No release authorizes the digest the bundle claims.
    const missing = createEnclavaProviderFetch(options());
    proofDigest = unapproved;
    await expect(missing(`${origin}/`, paid)).rejects.toMatchObject({
      code: "ENCLAVA_POLICY_MISMATCH", message: expect.stringContaining("No signed kind-8428 release"),
    });
    expect(requests).toHaveLength(0);

    // With a matching release, the composed policy pins the attested digest, so
    // a descriptor that lies cannot widen what the verifier accepts.
    appraiseHook = async input => {
      const parsed = JSON.parse(input.policyJson);
      expect(parsed.target.image_digests).toEqual([digest]);
      return pass(input);
    };
    await (await createEnclavaProviderFetch(options())(`${origin}/`, paid)).text();
    expect(requests).toHaveLength(1);
  });

  it("rejects an injected verifier's PASS when it omits the deployment identity check", async () => {
    const providerFetch = createEnclavaProviderFetch({ ...options(), appraiser: async input => {
      const appraisal = await pass(input);
      appraisal.checks = appraisal.checks.filter(c => c.id !== "deployment.identity");
      return appraisal;
    } });
    await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({ code: "ENCLAVA_CHANNEL_UNVERIFIED" });
    expect(requests).toHaveLength(0);
  });

  it("refuses an embedded policy override and writes nothing paid", async () => {
    await expect(createEnclavaProviderFetch(options(digest, teamKey, { policy: { required_checks: [] } }))(`${origin}/`))
      .rejects.toMatchObject({ code: "ENCLAVA_POLICY_MISMATCH" });
    expect(requests).toHaveLength(0);
  });

  it("rechecks not_after at the actual write, after a previous PASS", async () => {
    const expiry = Math.floor(Date.now() / 1000) + 60;
    const config = options(digest, teamKey, { not_after: expiry });
    const read = config.resolveIdentity;
    let expireAtWrite = false, calls = 0;
    config.resolveIdentity = () => {
      if (expireAtWrite && ++calls === 2) vi.spyOn(Date, "now").mockReturnValue(expiry * 1000);
      return read();
    };
    const providerFetch = createEnclavaProviderFetch(config);
    try {
      await (await providerFetch(`${origin}/first`, paid)).text();
      expect(proofs).toHaveLength(1);
      expireAtWrite = true;
      await expect(providerFetch(`${origin}/second`, paid)).rejects.toMatchObject({ code: "ENCLAVA_POLICY_MISMATCH" });
      // Each request reads a fresh proof to learn the digest, but no second
      // paid request is written.
      expect(proofs).toHaveLength(2);
      expect(requests.map(r => r.path)).toEqual(["/first"]);
    } finally { vi.restoreAllMocks(); }
  });

  it("refuses a runtime that cannot expose the TLS peer certificate", () => {
    // The runtime probe accepts Node and Bun by capability, not by name; a
    // runtime whose TLSSocket cannot report the appraised peer must be refused
    // before any request is built.
    const original = TLSSocket.prototype.getPeerX509Certificate;
    // @ts-expect-error simulating a runtime without the capability
    TLSSocket.prototype.getPeerX509Certificate = undefined;
    try {
      expect(() => createEnclavaProviderFetch(options())).toThrow(/Node-compatible runtime/);
    } finally {
      TLSSocket.prototype.getPeerX509Certificate = original;
    }
  });

  it("does not impose a 60s header deadline on a caller-budgeted request", async () => {
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now").mockImplementation(now);
    const config = options();
    const readIdentity = config.resolveIdentity;
    let reads = 0;
    config.resolveIdentity = () => {
      // Advance past the old transport-only budget at the pre-write recheck.
      if (++reads === 2) clock.mockImplementation(() => now() + 65_000);
      return readIdentity();
    };
    try {
      const response = await createEnclavaProviderFetch(config)(`${origin}/v1/messages`, {
        ...paid, signal: new AbortController().signal,
      });
      expect(await response.text()).toBe("provider response");
    } finally { clock.mockRestore(); }
  });

  it("times out a pending JSON body read and closes its socket with default settings", async () => {
    reply = res => { res.writeHead(200, { "content-type": "application/json" }).flushHeaders(); };
    const response = await createEnclavaProviderFetch(options())(`${origin}/v1/responses`, paid);
    const closed = new Promise(resolve => requests[0].socket.once("close", resolve));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const read = expect(response.text()).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(300_001);
      await read;
      await closed;
    } finally { vi.useRealTimers(); }
  }, 2_000);

  it("does not cap large SSEs advertised with MIME whitespace", async () => {
    reply = res => { res.writeHead(200, { "content-type": "Text/Event-Stream ; charset=utf-8",
      "content-length": 16 * 1024 * 1024 + 1 }).write("data: ok\n\n"); };
    const response = await createEnclavaProviderFetch(options())(`${origin}/v1/responses`, paid);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: ok\n\n");
    await reader.cancel();
  });

  it("rejects an overrun of the monotonic write budget even when appraisal blocks the event loop", async () => {
    appraiseHook = async input => {
      const appraisal = await pass(input);
      const start = performance.now();
      while (performance.now() - start < 325) { /* synchronous WASM surrogate */ }
      return appraisal;
    };
    const providerFetch = createEnclavaProviderFetch({ ...options(), timeoutMs: 300 });
    await expect(providerFetch(`${origin}/v1/messages`, paid)).rejects.toMatchObject({
      code: "ENCLAVA_CHANNEL_UNVERIFIED", cause: expect.objectContaining({ message: expect.stringContaining("headers budget") }),
    });
    expect(proofs).toHaveLength(1);
    expect(requests).toHaveLength(0);
  });

  it("retains an explicit transport headers timeout after submission even with a caller signal", async () => {
    const submitted = deferred();
    reply = () => submitted.resolve();
    const providerFetch = createEnclavaProviderFetch({ ...options(), timeoutMs: 90_000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const rejection = expect(providerFetch(`${origin}/v1/messages`, {
        ...paid, signal: new AbortController().signal,
      })).rejects.toBeInstanceOf(ProviderDeadlineError);
      await submitted.promise;
      await vi.advanceTimersByTimeAsync(90_001);
      await rejection;
      expect(requests).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it.each(["proof", "postwrite"] as const)("classifies an SDK deadline in %s by submission state", async phase => {
    const reachedPhase = deferred();
    const handle = createDeadlineHandle({ deadlines: { ttfbMs: 50 } });
    // Arm after the desired boundary so the test does not rely on TLS latency.
    handle.suspend();
    const config = options();
    if (phase === "proof") {
      replyProof = res => { reachedPhase.resolve(); void result.then(() => res.end()); };
    } else {
      reply = () => { reachedPhase.resolve(); };
    }
    const result = createEnclavaProviderFetch(config)(`${origin}/v1/messages`, {
      ...paid, signal: handle.signal,
    }).catch(error => error);
    try {
      await reachedPhase.promise;
      handle.armTtfb();
      const error = await result;
      if (phase === "postwrite") {
        expect(error).toBe(handle.reason());
        expect(requests).toHaveLength(1);
      } else {
        expect(error).toBeInstanceOf(ProviderPrewriteError);
        expect(error.cause).toBe(handle.reason());
        expect(requests).toHaveLength(0);
      }
    } finally { handle.dispose(); }
  });

  it("does not mistake a caller's TimeoutError for an SDK deadline", async () => {
    const controller = new AbortController();
    const userTimeout = new DOMException("caller deadline", "TimeoutError");
    const config = options();
    const readIdentity = config.resolveIdentity;
    config.resolveIdentity = () => {
      controller.abort(userTimeout);
      return readIdentity();
    };
    await expect(createEnclavaProviderFetch(config)(`${origin}/v1/messages`, {
      ...paid, signal: controller.signal,
    })).rejects.toBe(userTimeout);
    expect(connections).toHaveLength(0);
  });

  it.each(["withdrawn", "replaced"] as const)("writes nothing when local admission is %s during appraisal", async mode => {
    const started = deferred();
    const finish = deferred();
    const config = options();
    const original = config.resolveIdentity();
    let admit = config.resolveIdentity;
    config.resolveIdentity = () => admit();
    config.appraiser = async input => {
      started.resolve();
      await finish.promise;
      return pass(input);
    };
    const result = createEnclavaProviderFetch(config)(`${origin}/v1/wallet/topup`, paid);
    const rejected = expect(result).rejects.toMatchObject({
      code: mode === "withdrawn" ? "ENCLAVA_IDENTITY_UNAVAILABLE" : "ENCLAVA_IDENTITY_MISMATCH",
    });
    await started.promise;
    if (mode === "withdrawn") admit = () => { throw new Error("Review withdrawn"); };
    else {
      const { tags, kind, content } = original.announcement;
      const announcement = finalizeEvent({ kind, content, tags, created_at: 2 }, nodeKey);
      admit = () => ({ ...original, announcement });
    }
    finish.resolve();
    await rejected;
    expect(requests).toHaveLength(0);
  });

  it("keeps SSE alive after the headers budget and aborts the socket mid-stream", async () => {
    let remote!: ServerResponse;
    reply = res => {
      remote = res;
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write("data: one\n\n");
    };
    const controller = new AbortController();
    const response = await createEnclavaProviderFetch({ ...options(), timeoutMs: 250 })(`${origin}/v1/responses`, {
      ...paid, signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe("data: one\n\n");
    await new Promise(resolve => setTimeout(resolve, 275));
    remote.write("data: two\n\n");
    expect(decoder.decode((await reader.read()).value)).toBe("data: two\n\n");
    const socket = requests[0].socket;
    const closed = new Promise(resolve => socket.once("close", resolve));
    const pending = reader.read();
    const reason = new Error("caller stopped stream");
    const rejection = expect(pending).rejects.toBe(reason);
    controller.abort(reason);
    await rejection;
    await closed;
  });

  it("cancels the provider connection when the response reader is cancelled", async () => {
    reply = res => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
    };
    const response = await createEnclavaProviderFetch(options())(`${origin}/v1/responses`, paid);
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const closed = new Promise(resolve => requests[0].socket.once("close", resolve));
    await reader.cancel();
    await closed;
  });

  it("never reconnects when the appraised socket dies before write", async () => {
    appraiseHook = async input => {
      // connections[0] is the proof fetch; the paid socket is the second.
      const socket = connections[1]!;
      const closed = new Promise(resolve => socket.once("close", resolve));
      socket.destroy();
      await closed;
      // Give the other end of the loopback connection a turn to observe EOF.
      await new Promise(resolve => setImmediate(resolve));
      return pass(input);
    };
    const providerFetch = createEnclavaProviderFetch({ ...options(), ttlMs: 0 });
    await expect(providerFetch(`${origin}/v1/messages`, paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
    expect(requests).toHaveLength(0);
    expect(proofs).toHaveLength(1);
    expect(connections).toHaveLength(2);
  });

  it("retries a rate-limited proof fetch before writing the paid request", async () => {
    let attempt = 0;
    replyProof = res => {
      if (attempt++ === 0) {
        res.writeHead(429, { "retry-after": "0" }).end();
        return;
      }
      res.writeHead(200, { "content-type": ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE });
      res.end(enclavaProofBundle(digest, origin));
    };
    const providerFetch = createEnclavaProviderFetch({ ...options(), ttlMs: 0 });
    const response = await providerFetch(`${origin}/v1/chat/completions`, paid);
    expect(await response.text()).toBe("provider response");
    expect(proofs).toHaveLength(2);
    expect(requests).toHaveLength(1);
  });

  it("appraises each fresh challenge separately, even concurrently on the same peer key", async () => {
    const started = deferred();
    const finish = deferred();
    const first = new AbortController();
    const second = new AbortController();
    const appraiser = vi.fn(async input => {
      started.resolve();
      await finish.promise;
      return pass(input);
    });
    const providerFetch = createEnclavaProviderFetch({ ...options(), appraiser, failureTtlMs: 0 });
    const stopped = providerFetch(`${origin}/v1/chat/completions`, { ...paid, signal: first.signal });
    const continued = providerFetch(`${origin}/v1/chat/completions`, { ...paid, signal: second.signal });
    const stopping = expect(stopped).rejects.toThrow("caller cancelled");
    await started.promise;
    // One proof fetch and one paid socket per concurrent request.
    await vi.waitFor(() => expect(appraiser).toHaveBeenCalledTimes(2));
    expect(connections).toHaveLength(4);
    first.abort(new Error("caller cancelled"));
    await stopping;
    finish.resolve();
    expect(await (await continued).text()).toBe("provider response");
    expect(requests).toHaveLength(1);
    // The two issued challenges were independently appraised.
    expect(appraiser).toHaveBeenCalledTimes(2);
    expect(proofs).toHaveLength(2);
    expect(await (await providerFetch(`${origin}/v1/chat/completions`, paid)).text()).toBe("provider response");
    // This request cannot inherit either concurrent result.
    expect(proofs).toHaveLength(3);
    expect(appraiser).toHaveBeenCalledTimes(3);
    const challenges = appraiser.mock.calls.map(([input]) => input.context.challenge_nonce).sort();
    expect(challenges).toEqual(proofs.map(p => Buffer.from(p.nonce, "base64url").toString("hex")).sort());
    expect(new Set(challenges).size).toBe(3);
  });

  it("appraises a new proof even after a previous appraisal failed", async () => {
    const appraiser = vi.fn(async input => ({ ...(await pass(input)), verdict: "FAIL" as const }));
    const providerFetch = createEnclavaProviderFetch({ ...options(), appraiser });
    for (let i = 0; i < 2; i++) {
      await expect(providerFetch(`${origin}/v1/chat/completions`, { ...paid, signal: new AbortController().signal }))
        .rejects.toBeInstanceOf(ProviderPrewriteError);
    }
    expect(appraiser).toHaveBeenCalledTimes(2);
    expect(proofs).toHaveLength(2);
    expect(requests).toHaveLength(0);
  });

  it("buffers a finite sealed Request body, recomputes framing, and does not follow provider redirects", async () => {
    reply = res => res.writeHead(307, { location: "/never" }).end("redirect");
    const request = new Request(`${origin}/v1/decisions`, {
      ...paid, headers: { ...paid.headers, "content-length": "999", "connection": "x-hop", "x-hop": "strip me", "host": "wrong" },
      body: new TextEncoder().encode(paid.body),
    });
    const response = await createEnclavaProviderFetch(options())(request, { signal: new AbortController().signal });
    expect(response.status).toBe(307);
    expect(await response.text()).toBe("redirect");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ body: paid.body,
      headers: { host: new URL(origin).host, "content-length": String(paid.body.length), authorization: "Bearer secret" } });
    expect(requests[0].headers).not.toHaveProperty("x-hop");
  });

  it("bounds sealed requests and body-bearing responses without mistaking them for prewrite failures", async () => {
    const limit = 16 * 1024 * 1024;
    const providerFetch = createEnclavaProviderFetch(options());
    const request = new Request(`${origin}/v1/decisions`, { ...paid, body: new Uint8Array(limit + 1) });
    await expect(providerFetch(request)).rejects.toBeInstanceOf(ProviderPrewriteError);
    expect(connections).toHaveLength(0);

    reply = res => res.writeHead(200, { "content-type": "application/json" }).end(Buffer.alloc(limit + 1));
    const response = await providerFetch(`${origin}/v1/decisions`, paid);
    await expect(response.text()).rejects.toThrow(`Enclava response exceeds ${limit} bytes`);
    expect(requests).toHaveLength(1);
  });

  it("rejects proof redirects before paid write and encoded paid responses only after write", async () => {
    const providerFetch = createEnclavaProviderFetch({ ...options(), failureTtlMs: 0 });
    const standardProof = replyProof;
    replyProof = res => res.writeHead(307, { location: "/never" }).end();
    await expect(providerFetch(`${origin}/v1/messages`, paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
    expect(requests).toHaveLength(0);
    replyProof = standardProof;
    reply = res => res.writeHead(200, { "content-encoding": "gzip" }).end("not gzip");
    const error = await providerFetch(`${origin}/v1/messages`, paid).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ProviderPrewriteError);
    expect(String(error)).toContain("Encoded responses");
    expect(requests).toHaveLength(1);
  });
});
