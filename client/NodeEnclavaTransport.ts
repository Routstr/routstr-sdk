import { readFile } from "node:fs/promises";
import { Agent, request } from "node:https";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { checkServerIdentity, connect, TLSSocket } from "node:tls";
import type { NostrEvent } from "applesauce-core/helpers";
import {
  attestEnclavaProvider,
  EnclavaAttestationError,
  fetchEnclavaProofBundle,
  createModuleEnclavaAppraiser,
  DEFAULT_ENCLAVA_FETCH_TIMEOUT_MS,
  MAX_ENCLAVA_PROOF_BUNDLE_BYTES,
  spkiSha256FromPeerCertificate,
  type EnclavaAppraiser,
  type EnclavaWasmVerifier,
} from "./EnclavaAttest";
import { DEFAULT_TTFB_TIMEOUT_MS } from "./deadlines";
import { isEventStreamContentType } from "./sse";
import { buildEnclavaPolicyForDigest, verifyEnclavaListingClaim, type EnclavaIdentityEvents } from "./EnclavaIdentityPolicy";
import { readEnclavaReleaseSelector } from "./EnclavaBundle";
import {
  assertCanonicalOrigin, isEnclavaPolicyError, isEnclavaReleaseMissingError, resolveEnclavaRelease, verifyEnclavaRelease,
} from "./EnclavaRelease";
import { setAttestationMetadata } from "./attestationMetadata";
import { EnclavaProviderPrewriteError } from "./EnclavaErrors";
export { EnclavaProviderPrewriteError } from "./EnclavaErrors";
import { ProviderDeadlineError, isProviderDeadlineError, isProviderPrewriteError, type ProviderFetch } from "./ProviderFetch";

export function createNodeEnclavaAppraiser(verifier: EnclavaWasmVerifier, wasmFile: string | URL | Uint8Array): EnclavaAppraiser {
  const init = verifier.default;
  if (!init) throw new Error("Expected the Enclava web WASM initializer");
  const pinnedBytes = wasmFile instanceof Uint8Array ? new Uint8Array(wasmFile) : undefined;
  return createModuleEnclavaAppraiser({
    verify_bundle: verifier.verify_bundle.bind(verifier),
    default: async () => init({ module_or_path: pinnedBytes ?? await readFile(wasmFile as string | URL) }),
  });
}

const BUFFER_LIMIT = 16 * 1024 * 1024;
// https.request has no equivalent of fetch/undici's default non-streaming body inactivity limit.
const BODY_READ_TIMEOUT_MS = 300_000;

export interface EnclavaProviderConfig {
  coordinate: string;
  origin: string;
  releasePubkey: string;
  imageRepository: string;
  appraiser: EnclavaAppraiser;
  /** Synchronously read current, already-loaded, review-admitted listing and the pinned signer's stored releases. */
  resolveIdentity(): EnclavaIdentityEvents;
  ca?: string;
  /** Optional additional budget through response headers. Otherwise use the caller's signal, or 180 s for standalone calls without one. */
  timeoutMs?: number;
  /** Independent budget for proof retrieval and for each appraiser invocation. */
  proofTimeoutMs?: number;
  /**
   * Reuse window for a PASS on the same origin, listing and TLS key. A hit
   * skips the proof fetch and appraisal; the pre-write revalidation still runs.
   * Default 30 s, capped at 300 s; `0` appraises every request.
   */
  ttlMs?: number;
  /** Backoff for a rejected/inconclusive appraisal. Proof and HTTP 429 failures are never cached. `0` disables it. */
  failureTtlMs?: number;
}

function inTime<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function openSocket(url: URL, ca: string | undefined, signal: AbortSignal): Promise<TLSSocket> {
  signal.throwIfAborted();
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port: Number(url.port || 443),
      servername: isIP(hostname) ? undefined : hostname, ca, rejectUnauthorized: true,
      checkServerIdentity: (_, cert) => checkServerIdentity(hostname, cert), ALPNProtocols: ["http/1.1"] });
    const abort = () => socket.destroy();
    signal.addEventListener("abort", abort, { once: true });
    socket.on("error", reject); // Until HTTP owns the socket there is no other error listener.
    socket.once("close", () => {
      signal.removeEventListener("abort", abort);
      reject(signal.aborted ? signal.reason : new Error("TLS connection closed"));
    });
    socket.once("secureConnect", () => {
      if (!socket.authorized || (socket.alpnProtocol && socket.alpnProtocol !== "http/1.1")) {
        socket.destroy();
        reject(new Error("Expected an authorized HTTPS/1.1 connection"));
        return;
      }
      socket.disableRenegotiation();
      resolve(socket);
    });
  });
}

function sameOriginUrl(input: RequestInfo | URL, origin: string): URL {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password || url.hash) {
    throw new Error("Expected a same-origin HTTPS request without userinfo or fragment");
  }
  return url;
}

const HOP_HEADERS = /^(host|connection|keep-alive|content-length|transfer-encoding|upgrade|expect|te|trailer|proxy-.*|accept-encoding)$/i;
const FETCH_INIT_FIELDS = new Set(["method", "headers", "body", "signal", "redirect"]);

async function consumeRequestBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  checkBudget: () => void,
): Promise<Buffer> {
  const reader = body.getReader();
  let buffer = Buffer.alloc(0);
  let length = 0;
  try {
    for (;;) {
      checkBudget();
      const next = await inTime(reader.read(), signal);
      if (next.done) return buffer.subarray(0, length);
      if (!ArrayBuffer.isView(next.value) || Object.prototype.toString.call(next.value) !== "[object Uint8Array]") {
        throw new Error("Enclava request body must contain byte chunks");
      }
      const end = length + next.value.byteLength;
      if (end > BUFFER_LIMIT) throw new Error(`Enclava request exceeds ${BUFFER_LIMIT} bytes`);
      if (end > buffer.byteLength) {
        const larger = Buffer.allocUnsafe(Math.min(BUFFER_LIMIT, Math.max(4096, buffer.byteLength * 2, end)));
        buffer.copy(larger, 0, 0, length);
        buffer = larger;
      }
      buffer.set(next.value, length);
      length = end;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function toResponseStream(
  incoming: IncomingMessage,
  limit: number,
  cleanup: () => void,
  signal: AbortSignal,
  isEventStream: boolean,
): ReadableStream<Uint8Array> {
  const iterator = incoming[Symbol.asyncIterator]();
  let length = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Bound a pending read, not the whole body or a pause by the consumer.
      // The SDK owns the SSE inter-chunk deadline (which can be disabled).
      const timer = isEventStream ? undefined : setTimeout(() => {
        incoming.destroy(new ProviderDeadlineError("Enclava response body read timed out"));
      }, BODY_READ_TIMEOUT_MS);
      timer?.unref();
      try {
        signal.throwIfAborted();
        const next = await iterator.next();
        signal.throwIfAborted();
        if (next.done) {
          controller.close();
          cleanup();
          return;
        }
        length += next.value.byteLength;
        if (length > limit) throw new Error(`Enclava response exceeds ${limit} bytes`);
        controller.enqueue(next.value);
      } catch (error) {
        // Node commonly reports ECONNRESET after an abort. Preserve the SDK
        // deadline or caller cancellation instead of attributing the wrong fault.
        controller.error(signal.aborted ? signal.reason : error);
        cleanup();
      } finally {
        clearTimeout(timer);
      }
    },
    cancel: cleanup,
  }, { highWaterMark: 0 });
}

/** Own the exact socket until EOF, cancellation or failure, not just until headers. */
function send(
  socket: TLSSocket,
  url: URL,
  args: { method: string; headers: Record<string, string>; body?: Buffer; rejectRedirect?: boolean;
    limit?: number; onHeaders?: () => void; beforeWrite?: () => void },
  signal: AbortSignal,
): Promise<Response> {
  const agent = new Agent({ keepAlive: false, maxSockets: 1 });
  const cleanup = () => { agent.destroy(); socket.destroy(); };
  let used = false;
  agent.createConnection = () => {
    if (used || socket.destroyed || !socket.writable || socket.readableEnded) {
      throw new Error("Attested connection unavailable; will not reconnect");
    }
    used = true;
    return socket;
  };
  return new Promise<Response>((resolve, reject) => {
    const fail = (error: unknown) => { cleanup(); reject(error); };
    try {
      signal.throwIfAborted();
      const req = request(url, {
        agent, signal, method: args.method,
        headers: { ...args.headers, connection: "close", "accept-encoding": "identity",
          ...(args.body === undefined ? {} : { "content-length": args.body.byteLength }) },
      }, incoming => {
        try {
          const status = incoming.statusCode!;
          const encoding = incoming.headers["content-encoding"]?.trim().toLowerCase();
          if (encoding !== undefined && encoding !== "identity") {
            throw new Error("Encoded responses are unsupported in the Enclava transport");
          }
          if (args.rejectRedirect && status >= 300 && status < 400 && status !== 304) {
            throw new Error("Redirects are forbidden in the Enclava transport");
          }
          const headers = new Headers();
          for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
            headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
          }
          const bodyless = args.method === "HEAD" || [204, 205, 304].includes(status);
          const isSse = isEventStreamContentType(headers.get("content-type"));
          const limit = args.limit ?? (isSse ? Infinity : BUFFER_LIMIT);
          if (!bodyless && Number(headers.get("content-length")) > limit) {
            throw new Error(`Enclava response exceeds ${limit} bytes`);
          }
          // Ensure a socket failure after headers can't become an unhandled Node
          // error even if constructing the Response below fails before attachment.
          incoming.on("error", fail);
          const response = new Response(bodyless ? null : toResponseStream(incoming, limit, cleanup, signal, isSse), {
            status, statusText: incoming.statusMessage, headers,
          });
          args.onHeaders?.();
          resolve(response);
          if (bodyless) cleanup();
        } catch (error) {
          fail(error);
        }
      });
      req.once("error", fail);
      req.once("upgrade", (_response, upgraded) => {
        upgraded.destroy();
        fail(new Error("Protocol upgrades are unsupported in the Enclava transport"));
      });
      req.once("socket", assigned => {
        try {
          if (assigned !== socket || socket.destroyed || !socket.writable || socket.readableEnded) {
            throw new Error("Attested connection closed before write");
          }
          signal.throwIfAborted();
          args.beforeWrite?.();
          req.end(args.body);
        } catch (error) {
          fail(error);
        }
      });
    } catch (error) {
      fail(error);
    }
  });
}

function duration(value: number, name: string, min: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > 2_147_483_647) {
    throw new Error(`Invalid Enclava ${name}`);
  }
  return value;
}

/**
 * The transport needs a Node-compatible `node:https`/`node:tls` surface, not a
 * particular runtime name: a TLS socket that exposes the peer certificate,
 * renegotiation that can be disabled, and an Agent whose `createConnection`
 * can be pinned to that one socket. Node provides it, and so does Bun (verified
 * on Bun 1.4: `getPeerX509Certificate`, `disableRenegotiation`,
 * `Agent.createConnection` and request socket identity all behave like Node).
 * Runtimes that do not present `process.release.name` (Deno, browsers, workers)
 * are refused before any request is built.
 */
function assertTlsBindingRuntime(): void {
  const nodeCompatible = typeof process !== "undefined" && process.release?.name === "node";
  const canBindPeerCertificate =
    typeof TLSSocket.prototype.getPeerX509Certificate === "function" &&
    typeof TLSSocket.prototype.disableRenegotiation === "function" &&
    typeof Agent.prototype.createConnection === "function";
  if (!nodeCompatible || !canBindPeerCertificate) {
    throw new Error("Enclava TLS binding requires a Node-compatible runtime with peer-certificate access");
  }
}

/** One TLS socket per sensitive request. Never hand bytes to HTTP before appraisal. */
export function createEnclavaProviderFetch(config: EnclavaProviderConfig): ProviderFetch {
  assertTlsBindingRuntime();
  const { origin, coordinate, releasePubkey, imageRepository, ca, appraiser } = config;
  const resolveIdentity = config.resolveIdentity.bind(config);
  assertCanonicalOrigin(origin);
  if (typeof appraiser !== "function") throw new Error("A trusted Enclava appraiser is required");
  const explicitTimeoutMs = config.timeoutMs === undefined ? undefined : duration(config.timeoutMs, "request timeout", 1);
  const proofTimeoutMs = duration(config.proofTimeoutMs ?? DEFAULT_ENCLAVA_FETCH_TIMEOUT_MS, "proof timeout", 1);
  const failureTtlMs = duration(config.failureTtlMs ?? 5_000, "failure TTL", 0);
  const ttlMs = Math.min(duration(config.ttlMs ?? 30_000, "attestation TTL", 0), 300_000);

  /**
   * Transport-level PASS reuse, keyed by the three things that make an approval
   * specific: origin, the signed listing that admitted it, and the peer key the
   * appraisal bound. A hit means "a PASS for this origin, listing, signer and
   * TLS key was observed within ttlMs"; it does not claim fresh proof bytes.
   * The selector is kept so the release can be re-resolved before every write.
   */
  type CachedPass = {
    selector: { imageDigest: string; measurement: string };
    releaseId: string;
    bundleSha256: string;
    policySha256: string;
    expiresAt: number;
  };
  type CachedFailure = { expiresAt: number; error: unknown };
  const passCache = new Map<string, CachedPass>();
  const failureCache = new Map<string, CachedFailure>();
  const cacheKey = (listingId: string, spki: string) => `${origin}\n${listingId}\n${spki}`;
  const evictExpired = (nowMs: number) => {
    for (const [key, entry] of passCache) if (entry.expiresAt <= nowMs) passCache.delete(key);
    for (const [key, entry] of failureCache) if (entry.expiresAt <= nowMs) failureCache.delete(key);
  };

  const readVerifiedIdentity = () => {
    let identity: EnclavaIdentityEvents;
    try {
      identity = resolveIdentity();
    } catch (error) {
      if (isProviderPrewriteError(error)) throw error;
      if (isEnclavaPolicyError(error)) throw new EnclavaProviderPrewriteError("ENCLAVA_POLICY_MISMATCH", error.message, error);
      throw new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_UNAVAILABLE", "No admitted Enclava identity in discovery", error);
    }
    try {
      // Only the listing is admitted here. The release that authorizes this
      // request is resolved later, from the digest the enclave itself attests.
      return { claim: verifyEnclavaListingClaim(identity.announcement, { coordinate, origin }), releases: identity.releases };
    } catch (error) {
      throw new EnclavaProviderPrewriteError(
        isEnclavaPolicyError(error) ? "ENCLAVA_POLICY_MISMATCH" : "ENCLAVA_IDENTITY_MISMATCH",
        isEnclavaPolicyError(error)
          ? `Enclava policy: ${error.message}`
          : "Enclava identity does not match the configured pins",
        error,
      );
    }
  };

  const policyForProof = (identity: ReturnType<typeof readVerifiedIdentity>, selector: ReturnType<typeof readEnclavaReleaseSelector>) => {
    try {
      const release = resolveEnclavaRelease({ releases: identity.releases, releasePubkey, imageRepository, ...selector });
      return { release, ...buildEnclavaPolicyForDigest(identity.claim, release.imageDigest, release.platform) };
    } catch (error) {
      throw new EnclavaProviderPrewriteError(
        isEnclavaPolicyError(error) || isEnclavaReleaseMissingError(error) ? "ENCLAVA_POLICY_MISMATCH" : "ENCLAVA_IDENTITY_MISMATCH",
        isEnclavaReleaseMissingError(error)
          ? error.message
          : isEnclavaPolicyError(error)
            ? `Enclava policy: ${error.message}`
            : "Enclava release does not match the pinned signer or repository",
        error,
      );
    }
  };

  /**
   * Re-check the release that authorized a PASS (fresh or cached) against the
   * current store. Supersession, removal and expiry are refused here rather
   * than surfacing as "no matching release", which would hide the cause.
   */
  const revalidatedPolicy = (
    identity: ReturnType<typeof readVerifiedIdentity>,
    releaseId: string,
    selector: ReturnType<typeof readEnclavaReleaseSelector>,
    phase: string,
    evict: () => void,
  ) => {
    // A cached PASS is only good while the release that authorized it is still
    // the current selection. Removal, expiry and supersession are permanent for
    // this entry: evict it so the next request takes the miss path and
    // re-appraises, instead of failing for the rest of the TTL.
    const stored = identity.releases.find(event => event.id === releaseId);
    if (!stored) {
      evict();
      throw new EnclavaProviderPrewriteError("ENCLAVA_POLICY_MISMATCH",
        `Enclava release that authorized this request is no longer stored (${phase})`);
    }
    try {
      verifyEnclavaRelease(stored, releaseId, releasePubkey, imageRepository);
    } catch (error) {
      evict();
      throw new EnclavaProviderPrewriteError("ENCLAVA_POLICY_MISMATCH",
        `Enclava release that authorized this request is no longer usable (${phase}): ${
          error instanceof Error ? error.message : String(error)}`, error);
    }
    const currentPolicy = policyForProof(identity, selector);
    if (currentPolicy.release.event.id !== releaseId) {
      evict();
      throw new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_MISMATCH",
        `Enclava release changed during ${phase}`);
    }
    return currentPolicy;
  };

  const fetchProof: typeof fetch = async (input, init) => {
    const url = sameOriginUrl(input, origin);
    const signal = init?.signal ?? AbortSignal.timeout(proofTimeoutMs);
    const deadline = performance.now() + proofTimeoutMs;
    for (let attempt = 1; ; attempt++) {
      const socket = await openSocket(url, ca, signal);
      const response = await send(socket, url, { method: "GET",
        headers: { accept: new Headers(init?.headers).get("accept") ?? "" },
        limit: MAX_ENCLAVA_PROOF_BUNDLE_BYTES, rejectRedirect: true }, signal);
      if (response.status !== 429) return response;
      void response.body?.cancel().catch(() => {});
      if (attempt >= 3) return response;
      const header = response.headers.get("retry-after");
      const seconds = header === null ? NaN : Number(header);
      const at = header !== null && Number.isFinite(seconds) ? Date.now() + seconds * 1000 : header === null ? NaN : Date.parse(header);
      const retryAfter = Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
      const delay = retryAfter ?? Math.min(5_000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
      // Never sleep past the proof budget; surface the 429 instead of hanging.
      if (performance.now() + delay >= deadline) return response;
      await inTime(new Promise(resolve => setTimeout(resolve, delay)), signal);
    }
  };
  const boundedAppraiser: EnclavaAppraiser = async input => {
    const deadline = performance.now() + proofTimeoutMs;
    const signal = AbortSignal.timeout(proofTimeoutMs);
    const appraisal = await inTime(Promise.resolve().then(() => appraiser(input)), signal);
    if (performance.now() >= deadline) throw new Error("Enclava appraiser exceeded its proof budget");
    return appraisal;
  };

  return async function providerFetch(input, init) {
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const startedAt = performance.now();
    const deadline = new AbortController();
    // The SDK supplies its own signal: streaming and non-streaming inference
    // deliberately have different headers budgets. Do not silently shorten them.
    const timeoutMs = explicitTimeoutMs ?? (callerSignal ? undefined : DEFAULT_TTFB_TIMEOUT_MS);
    const timeout = () => new ProviderDeadlineError(`Enclava request exceeded its ${timeoutMs} ms headers budget`);
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(timeout()), timeoutMs);
    timer?.unref();
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
    const checkBudget = () => {
      signal.throwIfAborted();
      // A synchronous WASM appraisal can block the timer callback.
      if (timeoutMs !== undefined && performance.now() - startedAt >= timeoutMs) throw timeout();
    };
    let socket: TLSSocket | undefined;
    let submitted = false;
    try {
      signal.throwIfAborted();
      const url = sameOriginUrl(input, origin);
      if (init && (Object.keys(init).some(name => !FETCH_INIT_FIELDS.has(name)) || init.redirect === "follow" ||
          init.body instanceof ReadableStream)) {
        throw new Error("Unsupported fetch options or streaming init.body for the Enclava transport");
      }
      // A Request (e.g. the sealed EHBP payload) has a stream even when it
      // originated from a finite byte buffer. Read it with a strict byte cap.
      const outbound = new Request(input, { ...init, signal, redirect: "manual" });
      if (outbound.method.toUpperCase() === "CONNECT") throw new Error("HTTP tunnels are unsupported");
      const headers = outbound.headers;
      const nominated = new Set(headers.get("connection")?.split(",").map(value => value.trim().toLowerCase()));
      const wireHeaders: Record<string, string> = Object.create(null);
      headers.forEach((value, name) => {
        if (!HOP_HEADERS.test(name) && !nominated.has(name)) wireHeaders[name] = value;
      });
      const body = outbound.body ? await consumeRequestBody(outbound.body, signal, checkBudget) : undefined;
      checkBudget();
      const identity = readVerifiedIdentity();
      checkBudget();
      // The paid socket is opened before any proof work so a PASS can be reused
      // for this exact channel. Nothing is written to it until admission passes.
      socket = await openSocket(url, ca, signal);
      const cert = socket.getPeerX509Certificate();
      if (!cert) throw new Error("TLS peer has no certificate");
      const spki = await inTime(spkiSha256FromPeerCertificate(cert), signal);
      const reuseKey = cacheKey(identity.claim.announcementId, spki);
      const nowMs = Date.now();
      if (ttlMs > 0 || failureTtlMs > 0) evictExpired(nowMs);
      const cachedFailure = failureTtlMs > 0 ? failureCache.get(reuseKey) : undefined;
      if (cachedFailure && cachedFailure.expiresAt > nowMs) throw cachedFailure.error;
      const cachedPass = ttlMs > 0 ? passCache.get(reuseKey) : undefined;

      let selector: ReturnType<typeof readEnclavaReleaseSelector>;
      let policy: ReturnType<typeof policyForProof>;
      let bundleSha256: string;
      let policySha256: string;
      if (cachedPass && cachedPass.expiresAt > nowMs) {
        // A hit means this origin, listing, signer and TLS key already passed
        // within ttlMs. It is not a claim that these proof bytes were just
        // appraised: the recorded hashes are the ones that passed.
        selector = cachedPass.selector;
        policy = revalidatedPolicy(identity, cachedPass.releaseId, selector, "the reuse window", () => {
          passCache.delete(reuseKey);
          failureCache.delete(reuseKey);
        });
        bundleSha256 = cachedPass.bundleSha256;
        policySha256 = cachedPass.policySha256;
      } else {
        // Both selectors come from a fresh proof. They locate a signed release;
        // the verifier still has to authenticate this proof against its expectations.
        const proof = await inTime(fetchEnclavaProofBundle(origin, {
          fetchImpl: fetchProof, timeoutMs: proofTimeoutMs, signal,
        }), signal);
        checkBudget();
        selector = readEnclavaReleaseSelector(proof.bundle);
        policy = policyForProof(identity, selector);
        checkBudget();
        try {
          const attested = await inTime(attestEnclavaProvider({ origin, policy: policy.policy, channelSpkiSha256: spki,
            proofBundle: proof, appraiser: boundedAppraiser, signal,
          }), signal);
          const appraisal = attested.appraisal;
          if (appraisal.challenge_nonce !== proof.challengeNonce || appraisal.target_origin !== origin ||
              appraisal.bundle_sha256 !== attested.bundleSha256 || appraisal.policy_sha256 !== attested.policySha256 ||
              !appraisal.checks || [...policy.required].some(id => {
                const found = appraisal.checks!.filter(check => check?.id === id);
                return found.length !== 1 || found[0].outcome !== "PASS" ||
                  (id === "transport.tls_channel_spki" && (found[0].observed !== spki || found[0].expected !== spki));
              })) throw new Error("Enclava appraisal lacks the required bindings or passing checks");
          bundleSha256 = attested.bundleSha256;
          policySha256 = attested.policySha256;
          if (ttlMs > 0) {
            passCache.set(reuseKey, { selector, releaseId: policy.release.event.id,
              bundleSha256, policySha256, expiresAt: Date.now() + ttlMs });
          }
        } catch (error) {
          // Back off a rejected/inconclusive verdict for this channel. Proof
          // fetch and HTTP 429 failures are not appraisal results and are never
          // cached here: retrying must reach the network again.
          if (failureTtlMs > 0 && error instanceof EnclavaAttestationError &&
              (error.code === "ENCLAVA_ATTESTATION_REJECTED" || error.code === "ENCLAVA_ATTESTATION_INCONCLUSIVE")) {
            failureCache.set(reuseKey, { expiresAt: Date.now() + failureTtlMs, error });
          }
          throw error;
        }
      }
      // Proof retries finished before opening this socket. If it died during
      // appraisal, send() must fail before writing, never substitute another.
      const response = await send(socket, url, {
        method: outbound.method, headers: wireHeaders, body,
        rejectRedirect: (init?.redirect ?? (input instanceof Request ? input.redirect : undefined)) === "error",
        onHeaders: () => clearTimeout(timer),
        beforeWrite: () => {
          // Admission may have changed while waiting for appraisal. Read the
          // current local state on the same stack as req.end(), without yielding.
          const current = readVerifiedIdentity();
          if (current.claim.announcementId !== identity.claim.announcementId) {
            throw new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_MISMATCH", "Enclava identity changed during appraisal");
          }
          // Re-resolve against the current store so an expired or superseded
          // release cannot authorize a write, on a cache hit as much as after a
          // fresh appraisal. The release that authorized this request must
          // still be the one selected now.
          revalidatedPolicy(current, policy.release.event.id, selector, "appraisal", () => {
            passCache.delete(reuseKey);
            failureCache.delete(reuseKey);
          });
          checkBudget();
          submitted = true;
        },
      }, signal);
      setAttestationMetadata(response, { bundle_sha256: bundleSha256, policy_sha256: policySha256,
        channel_spki_sha256: spki, release_id: policy.release.event.id, listing_id: identity.claim.announcementId });
      socket = undefined; // The response body now owns cleanup.
      return response;
    } catch (error) {
      if (callerSignal?.aborted && signal.reason === callerSignal.reason) {
        const reason = callerSignal.reason;
        if (submitted || !isProviderDeadlineError(reason)) throw reason;
      }
      if (signal.aborted) error = signal.reason;
      if (submitted || isProviderPrewriteError(error)) throw error;
      throw new EnclavaProviderPrewriteError("ENCLAVA_CHANNEL_UNVERIFIED", "Enclava request failed before sending provider bytes", error);
    } finally {
      clearTimeout(timer);
      socket?.destroy();
    }
  };
}
