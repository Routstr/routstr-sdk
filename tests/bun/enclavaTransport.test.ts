import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import {
  ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE,
  enclavaSha256Hex,
  spkiSha256FromPeerCertificate,
  type EnclavaAppraiseInput,
} from "../../client/EnclavaAttest";
import {
  createDiscoveryAdapterFromStore,
  createEnclavaTransport,
  createMemoryDriver,
  createSdkStore,
  isEnclavaPrewriteError,
  ModelManager,
  noopLogger,
  type RoutstrResponse,
} from "@routstr/sdk/bun";
import { RoutstrClient, createStorageAdapterFromStore, createMemoryUsageTrackingDriver } from "@routstr/sdk";
import { createEnclavaTransport as createNodeTransport } from "@routstr/sdk/node";
import { createNodeEnclavaAppraiser, type EnclavaProviderConfig } from "../../client/NodeEnclavaTransport";
import { enclavaProofBundle, listingTag, nodeTag, enclavaReleaseContent, enclavaTestPolicy, passEnclavaTestAppraisal as pass } from "../fixtures/enclavaAppraisal";
import { ENCLAVA_TEST_TLS_CERT as cert, ENCLAVA_TEST_TLS_KEY as key } from "../fixtures/enclavaTls";

/**
 * Bun regression coverage for the Node-only Enclava transport.
 *
 * `createEnclavaProviderFetch` used to refuse every runtime whose name was not
 * "node", which excluded Bun even though Bun implements the `node:https` and
 * `node:tls` surface the transport relies on (peer certificate access,
 * `disableRenegotiation`, and an Agent whose `createConnection` can be pinned
 * to one socket). These tests exercise that surface on the runtime running the
 * suite, so CI's Bun job fails if a Bun upgrade drops one of the capabilities
 * the runtime probe accepts.
 */

const nodeKey = new Uint8Array(32).fill(1);
const teamKey = new Uint8Array(32).fill(2);
const reviewerKey = new Uint8Array(32).fill(3);
const coordinate = `38421:${getPublicKey(nodeKey)}:test`;
const imageRepository = "ghcr.io/routstr/core";
const digest = `sha256:${"a".repeat(64)}`;
const paid = { method: "POST", headers: { authorization: "Bearer secret" }, body: "private prompt" };

const VERIFIER_LOADER = `
let ready = false;
let wasmBytes = 0;
export default async ({ module_or_path }) => {
  wasmBytes = module_or_path.byteLength;
  // Instantiate the exact pinned bytes the caller handed us.
  new WebAssembly.Instance(new WebAssembly.Module(module_or_path));
  ready = true;
};
export function verify_bundle(bundle, policy, contextJson) {
  if (!ready) throw new Error("verify_bundle called before the WASM initializer ran");
  const context = JSON.parse(contextJson);
  const spki = context.observed_channel_spki_sha256;
  return JSON.stringify({
    verdict: "PASS",
    target_origin: context.expected_target_origin,
    challenge_nonce: context.challenge_nonce,
    wasm_bytes: wasmBytes,
    bundle_text: new TextDecoder().decode(bundle),
    policy_bytes: policy.length,
    checks: [
      { id: "binding.challenge_nonce", outcome: "PASS" },
      { id: "transport.tls_channel_spki", outcome: "PASS", observed: spki, expected: spki },
    ],
  });
}
`;

// A valid, empty WebAssembly module for testing explicit verifier overrides.
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

describe("Enclava attested transport on Bun", () => {
  let server: ReturnType<typeof createServer>;
  let origin: string;
  let policy: string;
  let connections: TLSSocket[];
  let bytes: Map<TLSSocket, number>;
  let requests: { path: string; headers: Record<string, unknown>; body: string; socket: TLSSocket }[];
  let proofs: { socket: TLSSocket; nonce: string }[];
  let reply: (res: ServerResponse) => void;
  let replyProof: (res: ServerResponse) => void;
  let appraiseHook: ((input: EnclavaAppraiseInput) => ReturnType<typeof pass>) | undefined;

  beforeEach(async () => {
    connections = [];
    requests = [];
    proofs = [];
    bytes = new Map();
    appraiseHook = undefined;
    replyProof = res => {
      res.writeHead(200, { "content-type": ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE });
      res.end(enclavaProofBundle(digest, origin));
    };
    reply = res => {
      res.writeHead(200, "provider status", { "x-routstr-request-id": "wallet-id" });
      res.end("provider response");
    };
    server = createServer({ key, cert }, (req, res) => {
      const url = new URL(req.url!, origin);
      const socket = req.socket as TLSSocket;
      if (url.pathname === "/.well-known/confidential/proof-bundle") {
        proofs.push({ socket, nonce: url.searchParams.get("nonce")! });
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
    policy = enclavaTestPolicy(digest, origin);
  });

  afterEach(async () => {
    for (const socket of connections) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function paidTransport(
    appraiser: EnclavaProviderConfig["appraiser"] = input => (appraiseHook ?? pass)(input),
    createTransport = createEnclavaTransport,
  ) {
    const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
    await hydrate;
    const discoveryAdapter = createDiscoveryAdapterFromStore(store);
    discoveryAdapter.setBaseUrlsList([origin]);
    const eventStore = new EventStore();
    const release = finalizeEvent({ kind: 8428, created_at: 1, tags: [],
      content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest),
    }, teamKey);
    const announcement = finalizeEvent({ kind: 38421, created_at: 1, content: "", tags: [
      ["d", "test"], ["u", origin], nodeTag(origin), listingTag(origin),
    ] }, nodeKey);
    const nodePubkey = getPublicKey(nodeKey);
    const review = finalizeEvent({ kind: 38425, created_at: 1, content: "", tags: [
      ["d", nodePubkey], ["node", nodePubkey], ["t", "lgtm"],
    ] }, reviewerKey);
    for (const event of [release, announcement, review]) eventStore.add(event);
    const modelManager = new ModelManager(discoveryAdapter, { eventStore, routstrPubkey: getPublicKey(reviewerKey), logger: noopLogger });
    const transport = createTransport({
      pins: [{ coordinate, origin, imageRepository, releasePubkey: getPublicKey(teamKey), ca: cert, appraiser }],
      modelManager, discoveryAdapter,
    });
    await transport.assertReady(origin, "required");
    return { transport, store, discoveryAdapter, releaseId: release.id, listingId: announcement.id };
  }

  test("accepts this runtime: the pinned bytes are appraised from a data: URL import", async () => {
    const verifier = await import(`data:text/javascript;base64,${btoa(VERIFIER_LOADER)}`);
    const appraiser = createNodeEnclavaAppraiser(verifier as never, EMPTY_WASM);

    const appraisal = await appraiser({
      bundle: new TextEncoder().encode("proof fixture"),
      policy: new TextEncoder().encode(policy),
      policyJson: policy,
      context: {
        challenge_nonce: "b".repeat(64),
        expected_target_origin: origin,
        now_unix_seconds: 1_700_000_000,
        observed_channel_spki_sha256: "c".repeat(64),
      },
    });

    expect(appraisal).toMatchObject({
      verdict: "PASS",
      target_origin: origin,
      challenge_nonce: "b".repeat(64),
      wasm_bytes: EMPTY_WASM.byteLength,
      bundle_text: "proof fixture",
      policy_bytes: new TextEncoder().encode(policy).byteLength,
    });
    expect(appraisal.checks?.find(check => check.id === "transport.tls_channel_spki"))
      .toMatchObject({ outcome: "PASS", observed: "c".repeat(64) });
  });

  test("pins the appraised socket and records the SPKI of the connection it used", async () => {
    const expectedSpki = await spkiSha256FromPeerCertificate(new X509Certificate(cert));
    let paidBytesBeforeAppraisal: number | undefined;

    appraiseHook = async input => {
      // The paid socket is opened first; the proof follows on its own connection.
      const paidSocket = connections.at(-2)!;
      paidBytesBeforeAppraisal = bytes.get(paidSocket);
      expect(input.context.observed_channel_spki_sha256).toBe(expectedSpki);
      expect(input.context.challenge_nonce).toBe(Buffer.from(proofs[0].nonce, "base64url").toString("hex"));
      expect(input.bundle).toEqual(enclavaProofBundle(digest, origin));
      // The proof never travels on the connection that carries the prompt.
      expect(proofs[0].socket).toBe(connections.at(-1));
      expect(proofs[0].socket).not.toBe(paidSocket);
      return pass(input);
    };

    const { transport, releaseId, listingId } = await paidTransport();
    const providerFetch = transport.fetch(origin, "required");
    const response = await providerFetch(`${origin}/v1/chat/completions`, paid);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("provider response");
    expect(paidBytesBeforeAppraisal).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ path: "/v1/chat/completions", body: paid.body });
    expect(requests[0].headers).toMatchObject(paid.headers);
    expect(requests[0].socket).toBe(connections[0]);
    expect(connections).toHaveLength(2);
    expect((response as RoutstrResponse).attestation).toEqual({
      channel_spki_sha256: expectedSpki,
      bundle_sha256: await enclavaSha256Hex(enclavaProofBundle(digest, origin)),
      policy_sha256: await enclavaSha256Hex(new TextEncoder().encode(policy)),
      release_id: releaseId, listing_id: listingId,
    });
  });

  test("a root client preserves its Node transport's proof on the response and usage row", async () => {
    const { transport, store, discoveryAdapter, releaseId, listingId } = await paidTransport(undefined, createNodeTransport);
    const baseUrl = `${origin}/`;
    const modelId = "loopback";
    discoveryAdapter.setCachedModels({ [baseUrl]: [{ id: modelId, name: modelId, sats_pricing: {
      prompt: 0, completion: 0, request: 1, image: 0, web_search: 0, internal_reasoning: 0,
      max_cost: 1, max_prompt_cost: 0, max_completion_cost: 0,
    } }] });
    const storage = createStorageAdapterFromStore(store);
    storage.setApiKey(baseUrl, "sk-test");
    storage.updateApiKeyBalance(baseUrl, 100);
    const usage = createMemoryUsageTrackingDriver();
    const mintUrl = "https://mint.invalid";
    const client = new RoutstrClient({
      getBalances: async () => ({}), getMintUnits: () => ({}), getActiveMintUrl: () => mintUrl,
      sendToken: async () => { throw new Error("unexpected spend"); },
      receiveToken: async () => { throw new Error("unexpected refund"); },
    }, storage, discoveryAdapter, "min", "apikeys", {
      logger: noopLogger, sdkStore: store, usageTrackingDriver: usage, enclava: { mode: "required", transport },
    });
    reply = res => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(res.req.url === "/v1/wallet/info" ? { balance: 100_000, api_key: "sk-test" }
        : { id: "test", usage: { prompt_tokens: 1, completion_tokens: 1, cost_sats: 0.25 } }));
    };
    const response = await client.routeRequest({ baseUrl, mintUrl, modelId, method: "POST",
      path: "/v1/chat/completions", body: { model: modelId }, pinnedProvider: true });
    await response.text();
    await response.finalize?.();
    const expected = {
      channel_spki_sha256: await spkiSha256FromPeerCertificate(new X509Certificate(cert)),
      bundle_sha256: await enclavaSha256Hex(enclavaProofBundle(digest, origin)),
      policy_sha256: await enclavaSha256Hex(new TextEncoder().encode(policy)),
      release_id: releaseId, listing_id: listingId,
    };
    expect(response.attestation).toEqual(expected);
    expect(await usage.list()).toMatchObject([{ attestation: expected }]);
  });

  test("writes zero paid bytes when the appraisal rejects", async () => {
    const { transport } = await paidTransport(async input => {
      const appraisal = await pass(input);
      appraisal.checks.at(-1)!.observed = "f".repeat(64);
      return appraisal;
    });

    const error = await transport.fetch(origin, "required")(`${origin}/v1/wallet/topup`, paid).catch(error => error);
    expect(isEnclavaPrewriteError(error)).toBe(true);
    expect(bytes.get(connections[0])).toBeUndefined();
    expect(requests).toHaveLength(0);
  });
});

/**
 * Optional override-path replay. Point these at independently verified files
 * (or the pair in vendor/enclava) and retained evidence for the same deployment:
 *
 *   ENCLAVA_VERIFIER_JS=/path/pkg/enclava_verifier_wasm.js \
 *   ENCLAVA_VERIFIER_WASM=/path/pkg/enclava_verifier_wasm_bg.wasm \
 *   ENCLAVA_POLICY=/path/trust-policy.json \
 *   ENCLAVA_BUNDLE=/path/evidence.bundle \
 *   ENCLAVA_BUNDLE_NONCE=<hex of the 32-byte challenge the bundle answered> \
 *   ENCLAVA_BUNDLE_SPKI=<hex SPKI of the channel that served it> \
 *   bun test tests/bun/enclavaTransport.test.ts
 */
const liveArtifacts = {
  js: process.env.ENCLAVA_VERIFIER_JS,
  wasm: process.env.ENCLAVA_VERIFIER_WASM,
  policy: process.env.ENCLAVA_POLICY,
  bundle: process.env.ENCLAVA_BUNDLE,
  nonce: process.env.ENCLAVA_BUNDLE_NONCE,
  spki: process.env.ENCLAVA_BUNDLE_SPKI,
};

test.skipIf(Object.values(liveArtifacts).some(value => !value))(
  "appraises a retained bundle with the pinned enclava-verifier-web WASM",
  async () => {
    const [js, wasm, policyBytes, bundle] = await Promise.all([
      readFile(liveArtifacts.js!),
      readFile(liveArtifacts.wasm!),
      readFile(liveArtifacts.policy!),
      readFile(liveArtifacts.bundle!),
    ]);
    const verifier = await import(`data:text/javascript;base64,${js.toString("base64")}`);
    const appraiser = createNodeEnclavaAppraiser(verifier as never, wasm);

    const appraisal = await appraiser({
      bundle,
      policy: policyBytes,
      policyJson: policyBytes.toString("utf8"),
      context: {
        challenge_nonce: liveArtifacts.nonce!,
        expected_target_origin: "https://enclava.redsh1ft.com",
        now_unix_seconds: Math.floor(Date.now() / 1000),
        observed_channel_spki_sha256: liveArtifacts.spki!,
      },
    });

    expect(appraisal.verdict).toBe("PASS");
    expect(appraisal.policy_sha256).toBe(await enclavaSha256Hex(policyBytes));
    expect(appraisal.bundle_sha256).toBe(await enclavaSha256Hex(bundle));
    const failed = (appraisal.checks ?? []).filter(check => check.outcome !== "PASS");
    expect(failed).toEqual([]);
  },
  30_000,
);
