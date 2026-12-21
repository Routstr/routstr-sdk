import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import type { ServerResponse } from "node:http";
import { TLSSocket } from "node:tls";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBundledEnclavaAppraiser, ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE, enclavaSha256Hex, spkiSha256FromPeerCertificate,
  type EnclavaAppraiseInput } from "../../client/EnclavaAttest";
import { createEnclavaProviderFetch, createOriginFetch, type EnclavaProviderConfig, type ProofHolds } from "../../client/NodeEnclavaTransport";
import { getAttestationMetadata } from "../../client/attestationMetadata";
import { createDeadlineHandle } from "../../client/deadlines";
import { PROVIDER_SUBMITTED, ProviderDeadlineError, ProviderPrewriteError } from "../../client/ProviderFetch";
import { ENCLAVA_TEST_TLS_CERT as cert, ENCLAVA_TEST_TLS_KEY as key } from "../fixtures/enclavaTls";

import { nodeTag, enclavaProofBundle, enclavaReleaseContent, enclavaTestPolicy, listingTag, passEnclavaTestAppraisal as pass, testNode } from "../fixtures/enclavaAppraisal";

const nodeKey = new Uint8Array(32).fill(1);
const teamKey = new Uint8Array(32).fill(2);
/** An unrelated signer: a different key making a claim about the same URL. */
const rivalKey = new Uint8Array(32).fill(3);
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
    return { coordinate, origin, releasePubkey: getPublicKey(teamKey), ca: cert,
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
      // The paid socket is opened first for the SPKI lookup; the proof uses its
      // own connection and never carries the prompt.
      expect(proofs[0].socket).toBe(connections[1]);
      return pass(input);
    };
    const config = options();
    const response = await createEnclavaProviderFetch(config)(`${origin}/custom?contains=query`, paid);
    expect(response.status).toBe(200);
    expect(response.statusText).toBe("provider status");
    expect(await response.text()).toBe("provider response");
    expect(requests[0]).toMatchObject({ path: "/custom?contains=query", body: paid.body, headers: paid.headers });
    expect(requests[0].socket).toBe(connections[0]);
    expect(requests[0].socket).not.toBe(proofs[0].socket);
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

  it("notifies PROVIDER_SUBMITTED only once the paid bytes are committed", async () => {
    const notify = vi.fn();
    const init = { ...paid, [PROVIDER_SUBMITTED]: notify } as unknown as RequestInit;
    const response = await createEnclavaProviderFetch(options())(`${origin}/v1/chat/completions`, init);
    expect(response.status).toBe(200);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);

    notify.mockClear();
    const failing = createEnclavaProviderFetch({ ...options(), appraiser: async input => {
      const appraisal = await pass(input);
      return { ...appraisal, verdict: "FAIL" };
    } });
    await expect(failing(`${origin}/v1/chat/completions`, init)).rejects.toBeInstanceOf(ProviderPrewriteError);
    expect(notify).not.toHaveBeenCalled();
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

  describe("multi-candidate selection by live proof", () => {
    /**
     * A distinct node tuple under an unrelated key: a different
     * org/application/keyring triple is a different verifier policy, so the
     * appraisal — not the candidate order — decides which claim is the enclave.
     */
    const A_TUPLE = { ...testNode, applicationId: "00000000-0000-4000-8000-0000000000aa" };
    function candidateA(created_at = 2, imageDigest = digest) {
      const release = finalizeEvent({ kind: 8428, created_at, tags: [],
        content: enclavaReleaseContent(`${imageRepository}@${imageDigest}`, imageDigest),
      }, teamKey);
      const announcement = finalizeEvent({ kind: 38421, created_at, content: "", tags: [
        ["d", "node-a"], ["u", origin], nodeTag(origin, A_TUPLE), listingTag(origin),
      ] }, rivalKey);
      return { announcement, releases: [release] };
    }
    /** Verdict from the composed policy, the way the real verifier decides. */
    const verdictFor = (input: EnclavaAppraiseInput, winner: string) =>
      JSON.parse(input.policyJson).target.application_ids[0] === winner;
    const appTuple = () => testNode.applicationId;
    const tupleA = () => A_TUPLE.applicationId;
    const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

    it("selects the candidate whose node tuple the live policy matches, not the first offered", async () => {
      const config = options();
      const B = config.resolveIdentity();
      const A = candidateA();
      const appraised: string[] = [];
      const providerFetch = createEnclavaProviderFetch({
        ...config,
        resolveIdentities: () => [A, B],
        appraiser: async input => {
          appraised.push(JSON.parse(input.policyJson).target.application_ids[0]);
          return verdictFor(input, appTuple()) ? pass(input) : { ...(await pass(input)), verdict: "FAIL" as const };
        },
      });
      const response = await providerFetch(`${origin}/`, paid);
      expect(await response.text()).toBe("provider response");
      // A was appraised first and rejected by its own tuple; B then matched.
      expect(appraised).toEqual([tupleA(), appTuple()]);
      expect(proofs).toHaveLength(1);            // one origin-wide proof
      expect(requests).toHaveLength(1);          // exactly one paid write
      expect(getAttestationMetadata(response)).toMatchObject({ listing_id: B.announcement.id });
      expect(getAttestationMetadata(response)!.listing_id).not.toBe(A.announcement.id);
    });

    it("attributes listing_id to the selected claim, which is not a proven signer", async () => {
      const config = options();
      const B = config.resolveIdentity();
      const response = await createEnclavaProviderFetch({
        ...config, resolveIdentities: () => [B],
      })(`${origin}/`, paid);
      await response.text();
      const metadata = getAttestationMetadata(response)!;
      expect(metadata.listing_id).toBe(B.announcement.id);
      expect(metadata.release_id).toBe(B.releases[0]!.id);
      expect(Object.keys(metadata).sort())
        .toEqual(["bundle_sha256", "channel_spki_sha256", "listing_id", "policy_sha256", "release_id"]);
    });

    it("fetches the proof once and ends the request when it fails, however many candidates", async () => {
      const config = options();
      replyProof = res => { res.writeHead(503); res.end("proof unavailable"); };
      await expect(createEnclavaProviderFetch({
        ...config, resolveIdentities: () => [candidateA(), config.resolveIdentity()],
      })(`${origin}/`, paid)).rejects.toMatchObject({
        code: "ENCLAVA_PROOF_HTTP_TRANSIENT", message: "Enclava proof endpoint returned HTTP 503",
      });
      expect(proofs).toHaveLength(1);
      expect(requests).toHaveLength(0);
    });

    it("writes nothing when no candidate's tuple passes", async () => {
      const config = options();
      const providerFetch = createEnclavaProviderFetch({
        ...config,
        resolveIdentities: () => [candidateA(), config.resolveIdentity()],
        appraiser: async input => ({ ...(await pass(input)), verdict: "FAIL" as const }),
      });
      await expect(providerFetch(`${origin}/v1/wallet/topup`, paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
      expect(requests).toHaveLength(0);
      expect(proofs).toHaveLength(1);
    });

    it("delivers the body exactly once and never replays a losing candidate", async () => {
      const config = options();
      const appraised: string[] = [];
      const providerFetch = createEnclavaProviderFetch({
        ...config,
        resolveIdentities: () => [candidateA(), config.resolveIdentity()],
        appraiser: async input => {
          appraised.push(JSON.parse(input.policyJson).target.application_ids[0]);
          return verdictFor(input, appTuple()) ? pass(input) : { ...(await pass(input)), verdict: "FAIL" as const };
        },
      });
      await (await providerFetch(`${origin}/`, paid)).text();
      expect(appraised).toEqual([tupleA(), appTuple()]);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.body).toBe(paid.body);
      expect(connections).toHaveLength(2); // one paid socket, one proof socket
    });

    it("reuses B's PASS warmed alone, then offered after A, without re-appraising", async () => {
      const config = options();
      const B = config.resolveIdentity();
      const A = candidateA();
      let appraised: string[] = [];
      let offer: readonly { announcement: NostrEvent; releases: readonly NostrEvent[] }[] = [B];
      const providerFetch = createEnclavaProviderFetch({
        ...config, ttlMs: 60_000,
        resolveIdentities: () => offer,
        appraiser: async input => {
          appraised.push(JSON.parse(input.policyJson).target.application_ids[0]);
          return verdictFor(input, appTuple()) ? pass(input) : { ...(await pass(input)), verdict: "FAIL" as const };
        },
      });
      // Warm B alone: this request earns the PASS.
      const first = await providerFetch(`${origin}/`, paid);
      expect(await first.text()).toBe("provider response");
      expect(appraised).toEqual([appTuple()]);
      expect(getAttestationMetadata(first)!.listing_id).toBe(B.announcement.id);

      // Now A leads. A must be appraised and rejected; B's PASS is reused.
      appraised = [];
      offer = [A, B];
      const second = await providerFetch(`${origin}/`, paid);
      await second.text();
      expect(appraised).toEqual([tupleA()]);
      expect(getAttestationMetadata(second)!.listing_id).toBe(B.announcement.id);
      // A was uncached, so this request legitimately fetched its one proof;
      // B's reuse then needed no further network work.
      expect(proofs).toHaveLength(2);
      expect(requests).toHaveLength(2); // one write per request, never a replay
    });

    it("refuses the write when a reused PASS expires during the final release scan", async () => {
      const config = options();
      const B = config.resolveIdentity();
      let now = 1_700_000_000_000;
      const realNow = Date.now;
      Date.now = () => now;
      // Arm the clock advance only for the pre-write scan, so the PASS is
      // legitimately live when the request is admitted and dies during
      // revalidation — not before it.
      let armOnScan = false;
      let fired = 0;
      const base = B.releases[0]!;
      const probe: typeof base = { ...base };
      Object.defineProperty(probe, "sig", {
        configurable: true,
        enumerable: true,
        get() {
          // `sig` is only touched by release verification, i.e. the scan itself.
          fired += 1;
          if (armOnScan && fired === 1) now += 120_000;
          return base.sig;
        },
      });
      try {
        const providerFetch = createEnclavaProviderFetch({
          ...config, ttlMs: 60_000, failureTtlMs: 0,
          resolveIdentities: () => [{ announcement: B.announcement, releases: [probe] }],
          appraiser: async input => pass(input),
        });
        // Warm B so the second request takes the cached-PASS path.
        await (await providerFetch(`${origin}/`, paid)).text();
        // The warming request verified the release more than once; what matters
        // is that it did scan, with the clock unarmed.
        expect(fired).toBeGreaterThan(0);
        fired = 0;
        now += 1_000;          // still inside ttlMs
        armOnScan = true;
        await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({
          code: "ENCLAVA_IDENTITY_MISMATCH",
          message: expect.stringContaining("expired"),
        });
        // The clock only moved because the scan ran: the PASS was live until then.
        expect(fired).toBeGreaterThan(0);
        expect(requests).toHaveLength(1); // only the warming write
      } finally {
        Date.now = realNow;
      }
    });

    it("refuses the write when the proof budget expires during the final release scan", async () => {
      // Cache-hit path: no appraisal runs, so no other boundary can catch this.
      // Only the shared-budget check after the final synchronous revalidation is
      // in a position to refuse.
      const realNow = performance.now.bind(performance);
      const config = options();
      const B = config.resolveIdentity();
      let offset = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + offset);
      const base = B.releases[0]!;
      let fired = 0;
      let armOnScan = false;
      const probe: typeof base = { ...base };
      Object.defineProperty(probe, "sig", {
        configurable: true, enumerable: true,
        get() {
          fired += 1;
          // Burn the whole proof budget inside the pre-write release scan.
          if (armOnScan && fired === 1) offset += 60_000;
          return base.sig;
        },
      });
      try {
        const providerFetch = createEnclavaProviderFetch({
          ...config, ttlMs: 60_000, failureTtlMs: 0, proofTimeoutMs: 15_000,
          resolveIdentities: () => [{ announcement: B.announcement, releases: [probe] }],
          appraiser: async input => pass(input),
        });
        await (await providerFetch(`${origin}/`, paid)).text();
        expect(requests).toHaveLength(1);
        fired = 0;
        armOnScan = true;
        await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({
          code: "ENCLAVA_IDENTITY_UNAVAILABLE",
          message: expect.stringContaining("budget exhausted"),
        });
        expect(fired).toBeGreaterThan(0); // the scan did run before refusing
        expect(requests).toHaveLength(1); // nothing written
      } finally {
        clock.mockRestore();
      }
    });

    it("does not renew a cached failure when it is merely reported", async () => {
      const config = options();
      const A = candidateA();
      let verdicts = 0;
      let now = 1_700_000_000_000;
      const realNow = Date.now;
      Date.now = () => now;
      try {
        const providerFetch = createEnclavaProviderFetch({
          ...config, failureTtlMs: 120,
          resolveIdentities: () => [A],
          appraiser: async input => {
            verdicts += 1;
            return { ...(await pass(input)), verdict: "FAIL" as const };
          },
        });
        await expect(providerFetch(`${origin}/`, paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
        expect(verdicts).toBe(1);
        // Inside the window: reported from cache, not re-appraised.
        now += 60;
        await expect(providerFetch(`${origin}/`, paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
        expect(verdicts).toBe(1);
        // Past the original window: re-appraised, so the TTL did not slide.
        now += 90;
        await expect(providerFetch(`${origin}/`, paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
        expect(verdicts).toBe(2);
      } finally {
        Date.now = realNow;
      }
    });

    it("stops even at a cached candidate once the proof budget is exhausted", async () => {
      // One transport instance with mutable candidates: B is warmed first, then
      // the same instance is offered [A, B]. The budget is monotonic, so this
      // test spends real time rather than faking the clock.
      const BUDGET_MS = 100;
      const config = options();
      const B = config.resolveIdentity();
      const A = candidateA();
      const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      let offer: readonly { announcement: NostrEvent; releases: readonly NostrEvent[] }[] = [B];
      let appraisals = 0;
      let wasted = false;
      const providerFetch = createEnclavaProviderFetch({
        ...config, ttlMs: 60_000, failureTtlMs: 0, proofTimeoutMs: BUDGET_MS,
        resolveIdentities: () => offer,
        appraiser: async input => {
          appraisals += 1;
          if (verdictFor(input, appTuple())) return pass(input);
          // Spend past the shared budget on the losing candidate.
          await sleep(BUDGET_MS * 3);
          return { ...(await pass(input)), verdict: "FAIL" as const };
        },
      });

      // Warm B alone on this instance, so a reusable PASS exists.
      await (await providerFetch(`${origin}/`, paid)).text();
      expect(appraisals).toBe(1);
      expect(requests).toHaveLength(1);

      // Same instance, now A leads. A exhausts the budget; B's cache hit must
      // not rescue the request.
      offer = [A, B];
      wasted = true;
      await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({
        code: "ENCLAVA_IDENTITY_UNAVAILABLE",
        message: expect.stringContaining("budget exhausted"),
      });
      expect(wasted).toBe(true);
      expect(appraisals).toBe(2);          // only A was appraised again
      expect(requests).toHaveLength(1);    // no second write
    });

    it("refuses to write when the appraised candidate stops being offered", async () => {
      const config = options();
      let offered = [config.resolveIdentity()];
      const providerFetch = createEnclavaProviderFetch({
        ...config,
        resolveIdentities: () => offered,
        appraiser: async input => { offered = []; return pass(input); },
      });
      await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({
        code: "ENCLAVA_IDENTITY_UNAVAILABLE",
      });
      expect(requests).toHaveLength(0);
    });

    it("refuses to write when the appraised candidate is replaced by another claim", async () => {
      const config = options();
      let offered = [config.resolveIdentity()];
      const providerFetch = createEnclavaProviderFetch({
        ...config,
        resolveIdentities: () => offered,
        appraiser: async input => { offered = [candidateA()]; return pass(input); },
      });
      await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({
        code: "ENCLAVA_IDENTITY_MISMATCH",
      });
      expect(requests).toHaveLength(0);
    });

    it("keeps the single-candidate contract when resolveIdentities is absent", async () => {
      const providerFetch = createEnclavaProviderFetch(options());
      await (await providerFetch(`${origin}/`, paid)).text();
      expect(requests).toHaveLength(1);
    });
  });

  it("reports why no advertised identity was admitted", async () => {
    const providerFetch = createEnclavaProviderFetch({
      ...options(),
      resolveIdentities: () => { throw new Error("Enclava provider is missing an enabled review or has a negative review"); },
    });
    await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({
      code: "ENCLAVA_IDENTITY_UNAVAILABLE",
      message: expect.stringContaining("missing an enabled review"),
    });
    expect(connections).toHaveLength(0);
  });

  it("checks final origin, policy and release signer before opening TLS", async () => {
    await expect(createEnclavaProviderFetch(options())("https://elsewhere.example/", paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
    // A different origin fails before any connection is opened.
    expect(connections).toHaveLength(0);
    await expect(createEnclavaProviderFetch(options(digest, teamKey, { not_after: 1 }))(`${origin}/v1/wallet/info`))
      .rejects.toMatchObject({ code: "ENCLAVA_POLICY_MISMATCH" });
    // A release from a foreign signer is not evidence at all: nothing the
    // configured release signer published is stored, so the refusal names the
    // evidence, not the attested digest.
    await expect(createEnclavaProviderFetch(options(digest, nodeKey))(`${origin}/v1/wallet/info`))
      .rejects.toMatchObject({ code: "ENCLAVA_POLICY_MISMATCH", message: expect.stringContaining("cannot authorize a proof") });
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

  it("refuses a release that expires inside the reuse window at pre-write", async () => {
    let clock = Date.now();
    const expiry = Math.floor(clock / 1000) + 60;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const config = options(digest, teamKey, { not_after: expiry });
      // Long TTL: the entry is still warm when the release expires.
      const providerFetch = createEnclavaProviderFetch({ ...config, ttlMs: 300_000 });
      await (await providerFetch(`${origin}/first`, paid)).text();
      expect(proofs).toHaveLength(1);
      clock += 61_000;
      await expect(providerFetch(`${origin}/second`, paid)).rejects.toMatchObject({
        code: "ENCLAVA_POLICY_MISMATCH", message: expect.stringContaining("expired"),
      });
      // The warm entry skipped a fresh proof fetch but still refused the write.
      expect(proofs).toHaveLength(1);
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
      // Advance past the 60 s header deadline at the pre-write recheck.
      if (++reads === 2) clock.mockImplementation(() => now() + 65_000);
      return readIdentity();
    };
    try {
      // The shared proof budget is deliberately wider than the jump above, so
      // this test keeps measuring only the header deadline: the pre-write
      // proof-budget check is covered by its own test.
      const response = await createEnclavaProviderFetch({ ...config, proofTimeoutMs: 120_000 })(`${origin}/v1/messages`, {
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
      // The paid socket is opened first, so it is connections[0].
      const socket = connections[0]!;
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

  it.each([[503, undefined, 15_000], [429, "25", 25_000], [429, "999", 60_000]] as const)(
    "shares HTTP %s backoff (Retry-After %s) without renewing it", async (status, retryAfter, duration) => {
      const holds: ProofHolds = new Map();
      const first = createOriginFetch(options(), holds);
      const otherPolicy = createOriginFetch(options(), holds);
      const ok = replyProof;
      replyProof = res => res.writeHead(status, retryAfter ? { "retry-after": retryAfter } : {}).end();
      const clock = vi.spyOn(performance, "now").mockReturnValue(100);
      try {
        await expect(first(`${origin}/`, paid)).rejects.toMatchObject({ code: "ENCLAVA_PROOF_HTTP_TRANSIENT" });
        replyProof = ok;
        clock.mockReturnValue(100 + duration - 1);
        await expect(otherPolicy(`${origin}/`, paid)).rejects.toThrow("backoff");
        expect(proofs).toHaveLength(1);
        expect(requests).toHaveLength(0);
        clock.mockReturnValue(100 + duration);
        await (await otherPolicy(`${origin}/`, paid)).text();
        expect(proofs).toHaveLength(2);
        expect(requests).toHaveLength(1);
      } finally { clock.mockRestore(); }
    });

  it("classifies a budget exhausted just as the proof arrives as a timeout", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const ok = replyProof;
    replyProof = res => { clock.mockReturnValue(15_001); ok(res); };
    const providerFetch = createEnclavaProviderFetch(options());
    try {
      await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({ code: "ENCLAVA_PROOF_TIMEOUT" });
      await expect(providerFetch(`${origin}/`, paid)).rejects.toThrow("backoff");
      expect(requests).toHaveLength(0);
      expect(proofs).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it("does not back off a 404 as a temporary outage", async () => {
    const providerFetch = createEnclavaProviderFetch(options());
    replyProof = res => res.writeHead(404).end("secret");
    for (let i = 0; i < 2; i++) {
      await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({
        code: "ENCLAVA_PROOF_HTTP", message: "Enclava proof endpoint returned HTTP 404", cause: undefined,
      });
    }
    expect(proofs).toHaveLength(2);
    expect(requests).toHaveLength(0);
  });

  it("reports a reset on the proof socket without sending inference", async () => {
    replyProof = res => res.destroy();
    const providerFetch = createEnclavaProviderFetch(options());
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      await expect(providerFetch(`${origin}/`, paid))
        .rejects.toMatchObject({ code: "ENCLAVA_PROOF_NETWORK", message: expect.stringContaining("ECONNRESET") });
      clock.mockReturnValue(9_999);
      await expect(providerFetch(`${origin}/`, paid)).rejects.toThrow("backoff");
      clock.mockReturnValue(10_000);
      await expect(providerFetch(`${origin}/`, paid)).rejects.toMatchObject({ code: "ENCLAVA_PROOF_NETWORK" });
      expect(proofs).toHaveLength(2);
      expect(requests).toHaveLength(0);
    } finally { clock.mockRestore(); }
  });

  it("keeps proof timeout distinct from an appraisal rejection", async () => {
    replyProof = () => {};
    await expect(createEnclavaProviderFetch({ ...options(), proofTimeoutMs: 100 })(`${origin}/`, paid))
      .rejects.toMatchObject({ code: "ENCLAVA_PROOF_TIMEOUT", message: expect.stringContaining("100 ms") });
    expect(requests).toHaveLength(0);
  });

  it("does not log malformed proof data or remote headers", async () => {
    replyProof = res => res.writeHead(200, { "content-type": "text/secret" }).end("secret");
    await expect(createEnclavaProviderFetch(options())(`${origin}/`, paid))
      .rejects.toMatchObject({ code: "ENCLAVA_PROOF_MALFORMED", cause: undefined, message: expect.not.stringContaining("secret") });
    expect(requests).toHaveLength(0);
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

  it("appraises concurrent challenges and then reuses the PASS on the same peer key", async () => {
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
    // Two requests arrived before either result was cached: each fetches a
    // proof and appraises its own challenge.
    await vi.waitFor(() => expect(appraiser).toHaveBeenCalledTimes(2));
    expect(connections).toHaveLength(4);
    first.abort(new Error("caller cancelled"));
    await stopping;
    finish.resolve();
    expect(await (await continued).text()).toBe("provider response");
    expect(requests).toHaveLength(1);
    expect(appraiser).toHaveBeenCalledTimes(2);
    expect(proofs).toHaveLength(2);
    // A later request on the same listing and peer key reuses the cached PASS.
    expect(await (await providerFetch(`${origin}/v1/chat/completions`, paid)).text()).toBe("provider response");
    expect(proofs).toHaveLength(2);
    expect(appraiser).toHaveBeenCalledTimes(2);
    const challenges = appraiser.mock.calls.map(([input]) => input.context.challenge_nonce).sort();
    expect(challenges).toEqual(proofs.map(p => Buffer.from(p.nonce, "base64url").toString("hex")).sort());
    expect(new Set(challenges).size).toBe(2);
  });

  it("backs off a rejected appraisal without caching a PASS", async () => {
    const appraiser = vi.fn(async input => ({ ...(await pass(input)), verdict: "FAIL" as const }));
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const providerFetch = createEnclavaProviderFetch({ ...options(), appraiser, failureTtlMs: 5_000 });
      await expect(providerFetch(`${origin}/v1/chat/completions`, paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
      expect(appraiser).toHaveBeenCalledTimes(1);
      expect(proofs).toHaveLength(1);
      // Inside the backoff window nothing is fetched or appraised again.
      await expect(providerFetch(`${origin}/v1/chat/completions`, paid)).rejects.toBeInstanceOf(ProviderPrewriteError);
      expect(appraiser).toHaveBeenCalledTimes(1);
      expect(proofs).toHaveLength(1);
      expect(requests).toHaveLength(0);
      // After the backoff a new proof and a new appraisal are required.
      clock += 5_001;
      appraiser.mockImplementation(async input => pass(input));
      expect(await (await providerFetch(`${origin}/v1/chat/completions`, paid)).text()).toBe("provider response");
      expect(appraiser).toHaveBeenCalledTimes(2);
      expect(proofs).toHaveLength(2);
      expect(requests).toHaveLength(1);
    } finally { vi.restoreAllMocks(); }
  });

  it("reuses a warm PASS with no proof fetch and no appraisal", async () => {
    const appraiser = vi.fn(async input => pass(input));
    const providerFetch = createEnclavaProviderFetch({ ...options(), appraiser });
    await (await providerFetch(`${origin}/first`, paid)).text();
    expect(proofs).toHaveLength(1);
    expect(appraiser).toHaveBeenCalledTimes(1);
    const second = await providerFetch(`${origin}/second`, paid);
    expect(await second.text()).toBe("provider response");
    expect(proofs).toHaveLength(1);
    expect(appraiser).toHaveBeenCalledTimes(1);
    // The hit records the cached appraisal hashes, not fabricated new ones.
    expect(getAttestationMetadata(second)).toMatchObject({
      bundle_sha256: await enclavaSha256Hex(enclavaProofBundle(digest, origin)),
      policy_sha256: await enclavaSha256Hex(new TextEncoder().encode(enclavaTestPolicy(digest, origin))),
    });
  });

  it("one proof fetch serves ten requests inside the reuse window", async () => {
    const appraiser = vi.fn(async input => pass(input));
    const providerFetch = createEnclavaProviderFetch({ ...options(), appraiser });
    for (let i = 0; i < 10; i++) await (await providerFetch(`${origin}/v1/chat/completions`, paid)).text();
    expect(requests).toHaveLength(10);
    expect(proofs).toHaveLength(1);
    expect(appraiser).toHaveBeenCalledTimes(1);
  });

  it("refetches after the reuse window expires", async () => {
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const appraiser = vi.fn(async input => pass(input));
      const providerFetch = createEnclavaProviderFetch({ ...options(), appraiser, ttlMs: 1_000 });
      await (await providerFetch(`${origin}/first`, paid)).text();
      clock += 1_001;
      await (await providerFetch(`${origin}/second`, paid)).text();
      expect(proofs).toHaveLength(2);
      expect(appraiser).toHaveBeenCalledTimes(2);
    } finally { vi.restoreAllMocks(); }
  });

  it("evicts a superseded PASS so the next request re-appraises", async () => {
    const base = options();
    const first = base.resolveIdentity().releases[0]!;
    const releases = [first];
    const appraiser = vi.fn(async input => pass(input));
    const providerFetch = createEnclavaProviderFetch({
      ...base, appraiser,
      resolveIdentity: () => ({ announcement: base.resolveIdentity().announcement, releases: [...releases] }),
    });
    const warm = await providerFetch(`${origin}/first`, paid);
    expect(await warm.text()).toBe("provider response");
    expect(getAttestationMetadata(warm)).toMatchObject({ release_id: first.id });
    expect(proofs).toHaveLength(1);

    // A newer release for the same digest and measurement supersedes the one
    // that authorized the warm PASS: that request is refused, but the stale
    // entry is evicted rather than poisoning the rest of the TTL.
    const newer = finalizeEvent({ kind: 8428, created_at: first.created_at + 1, tags: [],
      content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest) }, teamKey);
    releases.push(newer);
    await expect(providerFetch(`${origin}/second`, paid)).rejects.toMatchObject({
      code: "ENCLAVA_IDENTITY_MISMATCH", message: expect.stringContaining("changed"),
    });
    expect(proofs).toHaveLength(1);

    // The following request is a miss: it appraises the new release.
    const refreshed = await providerFetch(`${origin}/third`, paid);
    expect(await refreshed.text()).toBe("provider response");
    expect(getAttestationMetadata(refreshed)).toMatchObject({ release_id: newer.id });
    expect(proofs).toHaveLength(2);
    expect(appraiser).toHaveBeenCalledTimes(2);
    expect(requests.map(r => r.path)).toEqual(["/first", "/third"]);
  });

  it("misses the reuse cache when the signed listing changes", async () => {
    const config = options();
    const appraiser = vi.fn(async input => pass(input));
    const providerFetch = createEnclavaProviderFetch({ ...config, appraiser });
    await (await providerFetch(`${origin}/first`, paid)).text();
    expect(proofs).toHaveLength(1);
    const { announcement, releases } = config.resolveIdentity();
    const replacement = finalizeEvent({ ...announcement, created_at: announcement.created_at + 1 }, nodeKey);
    const reissued = createEnclavaProviderFetch({
      ...config, appraiser, resolveIdentity: () => ({ announcement: replacement, releases }),
    });
    await (await reissued(`${origin}/second`, paid)).text();
    expect(proofs).toHaveLength(2);
    expect(appraiser).toHaveBeenCalledTimes(2);
  });

  it("ttlMs=0 appraises every request", async () => {
    const appraiser = vi.fn(async input => pass(input));
    const providerFetch = createEnclavaProviderFetch({ ...options(), appraiser, ttlMs: 0 });
    for (let i = 0; i < 2; i++) await (await providerFetch(`${origin}/v1/chat/completions`, paid)).text();
    expect(proofs).toHaveLength(2);
    expect(appraiser).toHaveBeenCalledTimes(2);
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

describe("reuse cache peer-key scope", () => {
  const opensslAvailable = (() => {
    try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return true; } catch { return false; }
  })();
  const generated = (): { key: string; cert: string } => {
    const dir = mkdtempSync(join(tmpdir(), "enclava-peer-"));
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "2",
        "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
      return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "cert.pem"), "utf8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it.skipIf(!opensslAvailable)("misses when the peer presents a different TLS key", async () => {
    const other = generated();
    const releases = [finalizeEvent({ kind: 8428, created_at: 1, tags: [],
      content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest) }, teamKey)];
    let proofs = 0;
    const appraiser = vi.fn(async input => pass(input));
    const serve = (pair: { key: string; cert: string }, port: number) => new Promise<ReturnType<typeof createServer>>(resolve => {
      const server = createServer({ key: pair.key, cert: pair.cert }, (req, res) => {
        const url = new URL(req.url!, `https://127.0.0.1:${port}`);
        if (url.pathname === "/.well-known/confidential/proof-bundle") {
          proofs++;
          res.writeHead(200, { "content-type": ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE });
          res.end(enclavaProofBundle(digest, `https://127.0.0.1:${port}`));
          return;
        }
        res.writeHead(200).end("provider response");
      });
      server.listen(port, "127.0.0.1", () => resolve(server));
    });
    const first = await serve({ key, cert }, 0);
    const address = first.address();
    if (!address || typeof address === "string") throw new Error("Expected an address");
    const origin = `https://127.0.0.1:${address.port}`;
    const announcement = finalizeEvent({ kind: 38421, created_at: 1, content: "", tags: [
      ["d", "test"], ["u", origin], nodeTag(origin), listingTag(origin),
    ] }, nodeKey);
    try {
      const providerFetch = createEnclavaProviderFetch({
        coordinate: `38421:${getPublicKey(nodeKey)}:test`, origin,
        releasePubkey: getPublicKey(teamKey), ca: [cert, other.cert], ttlMs: 60_000,
        appraiser, resolveIdentity: () => ({ announcement, releases }),
      });
      await (await providerFetch(`${origin}/first`, paid)).text();
      expect(proofs).toBe(1);
      await new Promise<void>(resolve => first.close(() => resolve()));
      // Same origin and listing, new peer key: the warm PASS must not apply.
      const second = await serve(other, address.port);
      try {
        await (await providerFetch(`${origin}/second`, paid)).text();
        expect(proofs).toBe(2);
        expect(appraiser).toHaveBeenCalledTimes(2);
      } finally {
        await new Promise<void>(resolve => second.close(() => resolve()));
      }
    } finally {
      if (first.listening) await new Promise<void>(resolve => first.close(() => resolve()));
    }
  }, 20_000);
});
