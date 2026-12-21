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
  assertCanonicalOrigin, isEnclavaPolicyError, isEnclavaReleaseMissingError,
  isEnclavaReleaseUnauthorizableError, resolveEnclavaRelease, verifyEnclavaRelease,
} from "./EnclavaRelease";
import { setAttestationMetadata } from "./attestationMetadata";
import { isNetworkErrorCode, isTransientSocketErrorCode } from "../wallet/tokenUtils";
import { proofBackoffMs } from "./enclavaProofBackoff";
import { EnclavaProviderPrewriteError } from "./EnclavaErrors";
export { EnclavaProviderPrewriteError } from "./EnclavaErrors";
import { PROVIDER_SUBMITTED, ProviderDeadlineError, isProviderDeadlineError, isProviderPrewriteError, type ProviderFetch, type ProviderSubmittedNotifier } from "./ProviderFetch";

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

/** A listing claim that verified for this origin, plus the release signer's stored releases. */
interface EnclavaVerifiedIdentity {
  claim: ReturnType<typeof verifyEnclavaListingClaim>;
  releases: readonly NostrEvent[];
}

export interface EnclavaProviderConfig {
  origin: string;
  releasePubkey: string;
  appraiser: EnclavaAppraiser;
  /** Synchronously read current, already-loaded, review-admitted listing and the release signer's stored releases. */
  resolveIdentity(): EnclavaIdentityEvents;
  /**
   * Synchronously read *every* currently admissible listing for this origin,
   * already policy-filtered and ordered by preference, each with the release
   * signer's stored releases.
   *
   * A `38421` binds an author to an address, not to a URL, so two independent
   * keys may both publish a claim for the same origin and no signature can say
   * which of them serves the enclave. This is how a caller offers all of them;
   * the transport decides by live proof and writes nothing until one passes.
   *
   * Optional: when absent, `resolveIdentity` is the single candidate.
   */
  resolveIdentities?(): readonly EnclavaIdentityEvents[];
  ca?: string;
  /** Optional additional budget through response headers. Otherwise use the caller's signal, or `DEFAULT_TTFB_TIMEOUT_MS` (90 s) for standalone calls without one. */
  timeoutMs?: number;
  /**
   * One budget for *all* proof retrieval and appraisal work in a request,
   * shared across every candidate and started once per request. It is not a
   * per-appraisal allowance: a request holding several claims must not get
   * proportionally more time before it can refuse. Exhausting it refuses the
   * request rather than moving on to a candidate that might be cached.
   */
  proofTimeoutMs?: number;
  /**
   * Reuse window for a PASS on the same origin, listing and TLS key. A hit
   * skips the proof fetch and appraisal; the pre-write revalidation still runs.
   * Default 30 s, capped at 300 s; `0` appraises every request.
   */
  ttlMs?: number;
  /** Backoff for a rejected/inconclusive appraisal. Independent of transient proof backoff. `0` disables it. */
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
  return createOriginFetch(config, new Map());
}

// One map per transport, shared by both admission policies. Never share a PASS or
// a rejection across policies: only the availability of the proof endpoint.
export type ProofHolds = Map<string, { until: number; code: EnclavaProviderPrewriteError["code"] }>;
export function createOriginFetch(config: EnclavaProviderConfig, proofHolds: ProofHolds): ProviderFetch {
  assertTlsBindingRuntime();
  const { origin, releasePubkey, ca, appraiser } = config;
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

  const toPrewrite = (error: unknown): EnclavaProviderPrewriteError => {
    if (error instanceof EnclavaProviderPrewriteError) return error;
    if (isEnclavaPolicyError(error)) {
      return new EnclavaProviderPrewriteError("ENCLAVA_POLICY_MISMATCH", error.message, error);
    }
    const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
    return new EnclavaProviderPrewriteError(
      "ENCLAVA_IDENTITY_UNAVAILABLE",
      `No admitted Enclava identity in discovery${detail}`,
      error,
    );
  };

  /**
   * Every currently admissible candidate for this origin, verified as a listing
   * claim, in the order discovery offered them. At least one is required; a
   * candidate that does not verify is reported, not silently dropped, unless
   * another candidate does verify.
   */
  const readVerifiedIdentities = (): EnclavaVerifiedIdentity[] => {
    let offered: readonly EnclavaIdentityEvents[];
    try {
      offered = config.resolveIdentities ? config.resolveIdentities() : [resolveIdentity()];
    } catch (error) {
      throw toPrewrite(error);
    }
    if (offered.length === 0) {
      throw new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_UNAVAILABLE", "No admitted Enclava identity in discovery");
    }
    const verified: EnclavaVerifiedIdentity[] = [];
    const seen = new Set<string>();
    let invalid: unknown;
    for (const identity of offered) {
      try {
        // Only the listing is admitted here. The release that authorizes this
        // request is resolved later, from the digest the enclave itself attests.
        const claim = verifyEnclavaListingClaim(identity.announcement, { origin });
        if (seen.has(claim.announcementId)) continue;
        seen.add(claim.announcementId);
        verified.push({ claim, releases: identity.releases });
      } catch (error) {
        invalid ??= error;
      }
    }
    if (verified.length === 0) {
      throw invalid === undefined
        ? new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_UNAVAILABLE", "No admitted Enclava identity in discovery")
        : new EnclavaProviderPrewriteError(
          isEnclavaPolicyError(invalid) ? "ENCLAVA_POLICY_MISMATCH" : "ENCLAVA_IDENTITY_MISMATCH",
          isEnclavaPolicyError(invalid)
            ? `Enclava policy: ${(invalid as Error).message}`
            : "Enclava identity does not match the configured trust",
          invalid,
        );
    }
    return verified;
  };

  const policyForProof = (identity: EnclavaVerifiedIdentity, selector: ReturnType<typeof readEnclavaReleaseSelector>) => {
    try {
      const release = resolveEnclavaRelease({ releases: identity.releases, releasePubkey, ...selector });
      return { release, ...buildEnclavaPolicyForDigest(identity.claim, release.imageDigest, release.platform) };
    } catch (error) {
      throw new EnclavaProviderPrewriteError(
        isEnclavaPolicyError(error) || isEnclavaReleaseMissingError(error) ? "ENCLAVA_POLICY_MISMATCH" : "ENCLAVA_IDENTITY_MISMATCH",
        isEnclavaReleaseMissingError(error) || isEnclavaReleaseUnauthorizableError(error)
          ? error.message
          : isEnclavaPolicyError(error)
            ? `Enclava policy: ${error.message}`
            : "Enclava release does not match the release signer or repository",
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
    identity: EnclavaVerifiedIdentity,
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
      verifyEnclavaRelease(stored, releaseId, releasePubkey);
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

  // Do not attach the original cause: even its message may contain remote headers.
  function proofFailure(error: unknown, expired: boolean, bundleReceived: boolean): EnclavaProviderPrewriteError {
    const detail = error instanceof EnclavaAttestationError ? error : undefined;
    if (expired || detail?.timedOut) return new EnclavaProviderPrewriteError("ENCLAVA_PROOF_TIMEOUT",
      `Enclava proof retrieval timed out (shared budget: ${proofTimeoutMs} ms)`);
    const status = detail?.httpStatus;
    if (status !== undefined && Number.isInteger(status)) {
      const transient = status === 408 || status === 429 || status >= 500;
      return new EnclavaProviderPrewriteError(transient ? "ENCLAVA_PROOF_HTTP_TRANSIENT" : "ENCLAVA_PROOF_HTTP",
        `Enclava proof endpoint returned HTTP ${status}`);
    }
    if (bundleReceived || detail?.code === "ENCLAVA_BUNDLE_MALFORMED" || detail?.code === "ENCLAVA_BUNDLE_TOO_LARGE") {
      return new EnclavaProviderPrewriteError("ENCLAVA_PROOF_MALFORMED", "Enclava proof bundle is malformed or too large");
    }
    const code = (detail?.cause as { code?: unknown } | undefined)?.code;
    if (isNetworkErrorCode(code) || isTransientSocketErrorCode(code)) {
      return new EnclavaProviderPrewriteError("ENCLAVA_PROOF_NETWORK", `Enclava proof connection failed (${code})`);
    }
    return new EnclavaProviderPrewriteError("ENCLAVA_PROOF_UNAVAILABLE", "Enclava proof retrieval failed before appraisal");
  }

  const fetchProof = async (input: Parameters<typeof fetch>[0], init: RequestInit | undefined,
    onRateLimit: (delay?: number) => void): Promise<Response> => {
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
      const header = response.headers.get("retry-after");
      const seconds = header === null ? NaN : Number(header);
      const at = header !== null && Number.isFinite(seconds) ? Date.now() + seconds * 1000 : header === null ? NaN : Date.parse(header);
      const retryAfter = Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
      const delay = retryAfter ?? Math.min(5_000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
      // Never sleep past the proof budget; surface the 429 instead of hanging.
      if (attempt >= 3 || performance.now() + delay >= deadline) {
        onRateLimit(retryAfter);
        return response;
      }
      await inTime(new Promise(resolve => setTimeout(resolve, delay)), signal);
    }
  };
  /**
   * One budget for all proof and appraisal work in *one request*, not one per
   * candidate. Claims about a URL are cheap to publish and a client may hold
   * several, so a per-candidate budget would let the number of candidates
   * multiply the time this transport spends before it can refuse.
   */
  const proofBudget = (requestSignal: AbortSignal) => {
    // `performance.now()` is monotonic, so the deadline cannot be moved by a
    // clock adjustment, and every boundary recomputes from it rather than
    // relying on a cached flag.
    const deadlineAt = performance.now() + proofTimeoutMs;
    // One signal for every proof and appraisal sub-step, carrying both this
    // budget's own expiry and the request's cancellation. A sub-step bounded by
    // the budget alone would ignore a caller abort and an SDK deadline.
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(proofTimeoutMs)]);
    const remaining = () => deadlineAt - performance.now();
    const exhausted = () => remaining() <= 0;
    const guard = (phase: string) => {
      if (exhausted()) {
        throw new EnclavaProviderPrewriteError(
          "ENCLAVA_IDENTITY_UNAVAILABLE", `Enclava proof budget exhausted ${phase}`);
      }
    };
    const appraiseWithinBudget: EnclavaAppraiser = async input => {
      guard("before appraisal");
      const appraisal = await inTime(Promise.resolve().then(() => appraiser(input)), signal);
      guard("during appraisal");
      return appraisal;
    };
    return {
      signal,
      appraise: appraiseWithinBudget,
      guard,
      exhausted,
      /** Time left for a bounded sub-step; never zero, so a caller's own timeout still fires first. */
      remainingMs: () => Math.max(1, remaining()),
    };
  };

  return async function providerFetch(input, init) {
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    // Told when the request bytes are committed. Anything before that is
    // appraisal, not provider latency: a deadline that expires during it must
    // not read as a silent model route.
    const submittedNotifier = (init as Record<PropertyKey, unknown> | undefined)?.[PROVIDER_SUBMITTED];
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
      const identities = readVerifiedIdentities();
      checkBudget();
      // The paid socket is opened before any proof work so a PASS can be reused
      // for this exact channel. Nothing is written to it until one candidate is
      // admitted; a candidate that fails is only ever tried on this same socket
      // and never causes a retry, replay or second write.
      socket = await openSocket(url, ca, signal);
      const cert = socket.getPeerX509Certificate();
      if (!cert) throw new Error("TLS peer has no certificate");
      const spki = await inTime(spkiSha256FromPeerCertificate(cert), signal);
      if (ttlMs > 0 || failureTtlMs > 0) evictExpired(Date.now());

      // One proof and one selector for this request. The proof is an origin-wide
      // fact — the running enclave answers for this URL — so re-fetching it per
      // candidate would let extra claims multiply our network work, and would
      // let a *second* candidate silently retry a proof failure that is not
      // candidate-specific. It is obtained lazily, on the first candidate that
      // needs it, and a failure of it ends the request.
      let proof: Awaited<ReturnType<typeof fetchEnclavaProofBundle>> | undefined;
      let selector: ReturnType<typeof readEnclavaReleaseSelector> | undefined;
      const budget = proofBudget(signal);

      type Admitted = {
        identity: EnclavaVerifiedIdentity;
        reuseKey: string;
        selector: NonNullable<typeof selector>;
        policy: ReturnType<typeof policyForProof>;
        bundleSha256: string;
        policySha256: string;
        /** Wall-clock end of the reuse window; absent when this request earned the PASS. */
        expiresAt?: number;
        /** True when the PASS was reused from cache rather than appraised here. */
        reusedPass: boolean;
      };
      let admitted: Admitted | undefined;
      const rejected: unknown[] = [];

      /**
       * Look up this candidate's caches at the *current* time. Reuse is keyed by
       * listing and peer key, so a later candidate must not inherit an earlier
       * candidate's decision, and an entry that expired while we were appraising
       * a previous candidate must not be treated as live.
       */
      const cached = (reuseKey: string) => {
        const now = Date.now();
        if (failureTtlMs > 0) {
          const failure = failureCache.get(reuseKey);
          if (failure && failure.expiresAt > now) return { failure: failure.error, pass: undefined };
        }
        const pass = ttlMs > 0 ? passCache.get(reuseKey) : undefined;
        if (pass && pass.expiresAt > now) return { failure: undefined, pass };
        return { failure: undefined, pass: undefined };
      };

      for (const identity of identities) {
        checkBudget();
        // A cached candidate still costs a revalidation and a write, and a
        // request that has run out of proof budget must refuse rather than fall
        // through to a candidate whose answer happens to need no new proof.
        budget.guard("before selecting a candidate");
        const reuseKey = cacheKey(identity.claim.announcementId, spki);
        const evict = () => {
          passCache.delete(reuseKey);
          failureCache.delete(reuseKey);
        };
        // Distinguishes "this appraisal just failed" from "this candidate is
        // already in backoff". Only the former may (re)arm the failure TTL.
        let appraised = false;
        try {
          const hit = cached(reuseKey);
          // A cached rejection is this candidate's verdict for failureTtlMs.
          // Reporting it — rather than re-appraising — must not extend it: a
          // read cannot renew a TTL it did not earn.
          if (hit.failure !== undefined) throw hit.failure;
          if (hit.pass) {
            // A hit means this origin, listing, signer and TLS key already passed
            // within ttlMs. It is not a claim that these proof bytes were just
            // appraised: the recorded hashes are the ones that passed.
            admitted = {
              identity, reuseKey, selector: hit.pass.selector,
              policy: revalidatedPolicy(identity, hit.pass.releaseId, hit.pass.selector, "the reuse window", evict),
              bundleSha256: hit.pass.bundleSha256,
              policySha256: hit.pass.policySha256,
              expiresAt: hit.pass.expiresAt,
              reusedPass: true,
            };
            break;
          }
          if (!proof || !selector) {
            // A proof failure is origin-wide, not candidate-specific: the same
            // endpoint answers for every claim. It is therefore terminal for the
            // request — letting it become a candidate verdict would retry the
            // network once per claim, and a client may hold many.
            const hold = proofHolds.get(origin);
            if (hold && hold.until > performance.now()) {
              throw new EnclavaProviderPrewriteError(hold.code, `Enclava proof retrieval in backoff (${hold.code})`);
            }
            if (hold) proofHolds.delete(origin);
            let retryAfterMs: number | undefined;
            try {
              proof = await inTime(fetchEnclavaProofBundle(origin, {
                fetchImpl: (input, init) => fetchProof(input, init, delay => { retryAfterMs = delay; }),
                timeoutMs: budget.remainingMs(), signal: budget.signal,
              }), budget.signal);
              checkBudget();
              budget.guard("after retrieving the proof bundle");
              selector = readEnclavaReleaseSelector(proof.bundle);
            } catch (error) {
              signal.throwIfAborted();
              const failure = proofFailure(error, budget.signal.aborted || budget.exhausted(), proof !== undefined);
              const duration = proofBackoffMs(failure, retryAfterMs);
              const until = performance.now() + duration;
              // Concurrent probes must not shorten a Retry-After already observed.
              if (duration && until > (proofHolds.get(origin)?.until ?? 0)) {
                proofHolds.set(origin, { until, code: failure.code });
              }
              throw failure;
            }
          }
          // Per candidate: a different node tuple is a different verifier policy.
          const policy = policyForProof(identity, selector);
          checkBudget();
          appraised = true;
          const attested = await inTime(attestEnclavaProvider({ origin, policy: policy.policy, channelSpkiSha256: spki,
            proofBundle: proof, appraiser: budget.appraise, signal: budget.signal,
          }), budget.signal);
          const appraisal = attested.appraisal;
          if (appraisal.challenge_nonce !== proof.challengeNonce || appraisal.target_origin !== origin ||
              appraisal.bundle_sha256 !== attested.bundleSha256 || appraisal.policy_sha256 !== attested.policySha256 ||
              !appraisal.checks || [...policy.required].some(id => {
                const found = appraisal.checks!.filter(check => check?.id === id);
                return found.length !== 1 || found[0].outcome !== "PASS" ||
                  (id === "transport.tls_channel_spki" && (found[0].observed !== spki || found[0].expected !== spki));
              })) throw new Error("Enclava appraisal lacks the required bindings or passing checks");
          const passedAt = Date.now();
          admitted = { identity, reuseKey, selector, policy,
            bundleSha256: attested.bundleSha256, policySha256: attested.policySha256,
            reusedPass: false, ...(ttlMs > 0 ? { expiresAt: passedAt + ttlMs } : {}) };
          if (ttlMs > 0) {
            passCache.set(reuseKey, { selector, releaseId: policy.release.event.id,
              bundleSha256: admitted.bundleSha256, policySha256: admitted.policySha256,
              expiresAt: passedAt + ttlMs });
          }
          break;
        } catch (error) {
          // Back off a rejected/inconclusive verdict for this channel. Proof
          // fetch and HTTP 429 failures are not appraisal results and are never
          // cached here: origin-wide holds are separate. Only an
          // appraisal that actually ran arms the window, and it is armed from
          // that appraisal's own verdict, so reporting a cached failure on a
          // later request cannot extend it.
          if (appraised && failureTtlMs > 0 && error instanceof EnclavaAttestationError &&
              (error.code === "ENCLAVA_ATTESTATION_REJECTED" || error.code === "ENCLAVA_ATTESTATION_INCONCLUSIVE")) {
            failureCache.set(reuseKey, { expiresAt: Date.now() + failureTtlMs, error });
          }
          // A candidate that does not prove itself is not this node. Keep going:
          // nothing has been written and the next claim about this URL may be the
          // real enclave. Budget exhaustion and caller cancellation are terminal.
          signal.throwIfAborted();
          // Budget exhaustion is a request-level stop, not this candidate's
          // verdict: it must not be recorded as a reason to try the next one.
          if (error instanceof EnclavaProviderPrewriteError &&
              (error.code.startsWith("ENCLAVA_PROOF_") || error.code === "ENCLAVA_CHANNEL_UNVERIFIED")) throw error;
          budget.guard("while appraising");
          rejected.push(error);
        }
      }
      if (!admitted) {
        // No candidate proved itself. Nothing was written, so rethrow the first
        // reason unchanged: a typed refusal keeps its code, and an unclassified
        // failure still becomes ENCLAVA_CHANNEL_UNVERIFIED at the outer catch,
        // which is the contract every pre-write failure here already has.
        throw rejected[0] ?? new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_UNAVAILABLE",
          "No candidate Enclava listing for this origin proved itself");
      }
      const { identity, reuseKey, policy, bundleSha256, policySha256, expiresAt, reusedPass } = admitted;
      const chosenSelector = admitted.selector;
      // Proof retries finished before opening this socket. If it died during
      // appraisal, send() must fail before writing, never substitute another.
      const response = await send(socket, url, {
        method: outbound.method, headers: wireHeaders, body,
        rejectRedirect: (init?.redirect ?? (input instanceof Request ? input.redirect : undefined)) === "error",
        onHeaders: () => clearTimeout(timer),
        beforeWrite: () => {
          // Admission may have changed while waiting for appraisal. Read the
          // current local state on the same stack as req.end(), without yielding.
          const current = readVerifiedIdentities()
            .find(candidate => candidate.claim.announcementId === identity.claim.announcementId);
          if (!current) {
            throw new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_MISMATCH",
              "Enclava identity that was appraised is no longer admissible");
          }
          // Re-resolve against the current store so an expired or superseded
          // release cannot authorize a write, on a cache hit as much as after a
          // fresh appraisal. The release that authorized this request must
          // still be the one selected now. This is synchronous: nothing runs
          // between this check and the write below.
          revalidatedPolicy(current, policy.release.event.id, chosenSelector, "appraisal", () => {
            passCache.delete(reuseKey);
            failureCache.delete(reuseKey);
          });
          // Only a *reused* PASS carries a window that can close underneath this
          // request. A PASS earned by this request is by definition valid now, so
          // it is not subject to the reuse window at all — its own appraisal is
          // the authority, and applying the TTL here would refuse a write for a
          // decision this same request just made. Checked after revalidation,
          // immediately before marking the request submitted, so no synchronous
          // step can interleave.
          if (reusedPass && expiresAt !== undefined && Date.now() >= expiresAt) {
            throw new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_MISMATCH",
              "Enclava PASS expired before the request could be written");
          }
          // The shared proof budget covers everything this request spent
          // establishing trust, and the final release scan is part of that. It
          // is checked here, on the monotonic clock and through the same
          // combined signal, at the last synchronously reachable point before
          // the write — a budget that ran out during the scan must refuse the
          // request rather than authorize bytes with a decision it can no
          // longer stand behind.
          budget.guard("before writing");
          budget.signal.throwIfAborted();
          checkBudget();
          submitted = true;
          if (typeof submittedNotifier === "function") {
            (submittedNotifier as ProviderSubmittedNotifier)();
          }
        },
      }, signal);
      // `listing_id` names the signed claim this request was appraised under: the
      // candidate whose node tuple produced the policy that passed. It does not
      // name a proven signer. Several independent keys may sign a claim about one
      // URL, and a PASS proves the running enclave matches the *policy* built from
      // a claim's tuple, not that the claim's author operates that enclave. Use
      // `release_id` plus `bundle_sha256`/`policy_sha256` for anything that needs
      // a durable statement about what was verified.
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
