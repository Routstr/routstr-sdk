# Routstr SDK

This SDK lives under `sdk/` and exposes a framework-agnostic surface for Routstr API interactions. It separates business logic from UI and provides core types, discovery, client orchestration, wallet abstractions, and storage defaults.

## Entry Points

- `sdk/index.ts` exports core types, discovery, wallet interfaces, client, storage, utils.

## Core Modules

- Discovery: `ModelManager`, `MintDiscovery` in `sdk/discovery/`
  - Provider bootstrap, models cache, mint discovery, provider info cache
- Client: `RoutstrClient`, `ProviderManager`, `StreamProcessor` in `sdk/client/`
  - Main request flow, failover, streaming parsing
- Wallet: `CashuSpender`, `BalanceManager` in `sdk/wallet/`
  - Cashu spend/retry, refund handling

## Interfaces (app provides)

- `WalletAdapter`, `StorageAdapter`, `ProviderRegistry`, `StreamingCallbacks` in `sdk/wallet/interfaces.ts`
- `DiscoveryAdapter` in `sdk/discovery/interfaces.ts`

## Storage Defaults

- `sdk/storage/index.ts` exposes:
  - `getDefaultSdkDriver()` (localStorage -> sqlite -> memory)
  - `getDefaultSdkStore()`
  - `getDefaultUsageTrackingDriver()`
  - `getDefaultDiscoveryAdapter()`
  - `getDefaultStorageAdapter()`
  - `getDefaultProviderRegistry()`

Usage tracking is now stored separately from the Zustand-backed SDK state:

- browser: IndexedDB usage-tracking object store
- node: SQLite usage-tracking table
- bun/ephemeral: in-memory usage-tracking driver

The usage tracking driver also exposes `migrate()` so apps can proactively move legacy blob data into the new backend during startup instead of waiting for the first append/read operation.

## Minimal Usage

```ts
import {
  ModelManager,
  MintDiscovery,
  RoutstrClient,
  getDefaultDiscoveryAdapter,
  getDefaultProviderRegistry,
  getDefaultStorageAdapter,
} from "@/sdk";

const discovery = getDefaultDiscoveryAdapter();
const providerRegistry = getDefaultProviderRegistry();
const storageAdapter = getDefaultStorageAdapter();

const modelManager = await ModelManager.init(discovery, {}, { torMode: false });
const baseUrls = discovery.getBaseUrlsList();
const mintDiscovery = new MintDiscovery(discovery);
await mintDiscovery.discoverMints(baseUrls);

const client = new RoutstrClient(
  walletAdapter,
  storageAdapter,
  providerRegistry,
  "min"
);
await client.fetchAIResponse(fetchOptions, streamingCallbacks);
```

## Payment mode

The client always settles requests with the provider's API key. The old
per-request `X-Cashu` mode was removed.

The constructor's `mode` argument is retained for signature compatibility and
only accepts `"apikeys"`; `getMode()` always returns `"apikeys"`. Pass it
explicitly if you already do, or omit it:

```ts
const client = new RoutstrClient(
  walletAdapter,
  storageAdapter,
  providerRegistry,
  "min", // alertLevel
  "apikeys" // deprecated: the only accepted value
);
```

## Confidential upstream (Bun/Node)

`routeRequests({ …, confidential: { trustedHosts, nodePubkeys, proverPath } })`
runs the request so the node relays ciphertext and never sees the prompt or the
response; chat completions and, on nodes that offer them, image generation. Only nodes advertising `confidential_upstream` for the model are
used; credentials and balance accounting are unchanged. Connections are kept
for the next request (framing "2", pre-warmed spares): a script that should exit
after its last request calls `closeConfidentialConnections()` (from
`@routstr/sdk/node` or `/bun`). See
[`client/confidential/README.md`](client/confidential/README.md).

## Enclava routing modes (Node.js and Bun)

Enclava is configured on `RoutstrClient`, not on individual requests. The host
chooses the mode. A node's identity is the `38421` listing it signs, so there is
nothing per-origin to configure: the release signer is the SDK's own Routstr
pubkey, the signed `8428` names its own image repository, and the listing's
coordinate is derived from the event itself. The Routstr team signs the image
and its platform profile once in a **v2 kind `8428`**; every node operator can
reference that event. Each node operator signs the org ID, app ID and keyring
fingerprint it claims for its own origin. The SDK supplies the global security
baseline and passes the assembled v1 policy to its bundled verifier.
Neither provider metadata nor request input may select executable verifier code.

A v2 kind `8428` carries the image facts plus a `platform` profile, not a
finished policy document. The SDK composes the effective verifier policy from
three signed-or-pinned inputs: the verified release, the node's signed
`enclava-node-v1` claim, and SDK constants (AMD root, TCB, guest policy, Sigstore
roots, workflow identity, mandatory checks). It is therefore not a byte-exact
copy of any team-authored policy file, by design rather than by regression.

| Mode | Eligible origins | Enclava attestation |
| --- | --- | --- |
| `off` | All otherwise eligible origins | None |
| `auto` | All otherwise eligible origins | Required when the selected origin publishes an enclave claim; a node without one routes normally |
| `required` | Origins that publish an enclave claim, including for forced routing and failover | Required, and the live proof is the admission decision |

Omitting `enclava` defaults to `off`. A transport without an explicit mode
selects `auto`; an empty options object warns and defaults to `off`. `required`
needs a transport at construction and when switching modes. `off` retains the
transport for a later switch but does not use it for provider requests.

`auto` and `required` share one admission rule for enclave origins: "prove it",
not "someone reviewed it". A signed claim is enough to become a candidate, and
the live appraisal decides. No review label, manual enable or pin is needed, and
wallet traffic (balance reads, top-ups, refunds) uses the same attested
admission as inference. A negative review label, an explicit manual disable, a
withdrawn listing or a failed proof still refuse the node. Review labels still
govern which ordinary providers the review sync offers; they are not a
precondition for an enclave origin. The two modes differ only for an origin that
publishes no claim: `auto` routes it over ordinary HTTPS, `required` refuses it.
**`exclude` has been removed**: node identity no longer comes from a host pin
list, so "unpinned nodes only" no longer names a set. Passing it is an error.

Use `client.getEnclavaMode()` to read the mode and `client.setEnclavaMode(mode)`
to switch it without network I/O. An operation keeps the mode it starts with
through dispatch, failover, and any top-ups it has already queued. A switch
only affects later operations. `client.isEnclavaPinned(baseUrl)` reports whether
this transport covers the origin — it publishes an enclave claim, or is named in
an explicit pin list — not whether its appraisal passed. The name predates the
removal of provider pins; a `required` refusal for an uncovered origin carries
reason `no-enclave-claim` (there is no pin list left to check).

Mode governs routing, not whether money can be recovered. For example, a
`required` client can still refund existing balances at origins that publish no
claim, over an unattested connection. Operations at a claiming origin are
attested in `auto` and `required`; `off` does not attest. An eligible provider may still
need a bootstrap deposit or top-up; use an isolated wallet for tests.

### Load trust and configure a shared client

Import the transport and trust APIs from `@routstr/sdk/node` or
`@routstr/sdk/bun`. The transport needs a Node-compatible `node:https` /
`node:tls` surface (peer-certificate access, `disableRenegotiation`, and an
`Agent` whose `createConnection` can be pinned to one socket). Node and Bun
(verified on Bun 1.4) provide it; the transport is not available in browsers,
Deno, or workers. Browsers cannot inspect the TLS peer key.

1. Configure the discovery relays and the trusted review signer on the shared
   manager if not using the defaults. Nothing else: the `38421` the node signs is
   its identity, the listing supplies its own coordinate, and the signed `8428`
   release names its own image and digest. `coordinate`, per-pin
   `releasePubkey`, `imageRepository`, `policyPath` and `policySha256` are
   refused by name rather than ignored.
2. The bundled verifier is the only one: a node's trust root is the SDK build,
   not a host-supplied file. Passing a pin list is optional and narrows transport
   budgets only (`origin`, `ttlMs`, `timeoutMs`, `proofTimeoutMs`, `failureTtlMs`,
   `ca`); omitting it covers every origin that publishes a claim. Use the
   transport-level `ca` for a loopback or private enclave that has no public
   chain.
3. Bootstrap providers and fetch models normally. Pins are **not** a provider
   registry. Use the **same** `ModelManager` and discovery adapter for the
   transport and the routing helpers. Prime signed identities before routing if
   you want the first request not to wait, and inspect each result. Request-time
   identity checks use loaded discovery state, not relays. Priming signed
   listings and reviews is **not** TLS appraisal. Forcing a provider does not
   create a failover pool.

```ts
import { ModelManager, RoutstrClient, createEnclavaTransport } from "@routstr/sdk/node";

// discoveryAdapter, walletAdapter, and storageAdapter are supplied by the host.
const modelManager = new ModelManager(discoveryAdapter);
const providers = await modelManager.bootstrapProviders(false);
await modelManager.fetchModels(providers);
const transport = createEnclavaTransport({ modelManager, discoveryAdapter });
const client = new RoutstrClient(walletAdapter, storageAdapter, discoveryAdapter, "min", "apikeys", {
  enclava: { mode: "required", transport },
});
for (const [origin, result] of await client.primeEnclavaProviders()) {
  if (result.status === "rejected") console.error(origin, result.reason);
}
// Pass client and modelManager to routeRequests. No per-request TEE flag.
```

The [typed Node example](examples/enclava-node.ts) also shows how to prepare
this client. Importing it does not contact a provider or spend funds.

**Migrating to 0.6.3:** `exclude` is gone, `pins` is optional, and a pin no
longer carries `coordinate`, `releasePubkey`, `imageRepository`, `policyPath` or
`policySha256`. Those fields are refused by name. `EnclavaNotEligibleReason` no
longer includes `pinned-excluded`.

**Migrating to 0.6.0:** There is no shim for `NodeRoutstrClient` or
`teeRequired`. Replace the subclass with a `RoutstrClient` using an injected
transport, and choose `required` on the client instead of adding a flag to
requests. Use the SDK's branded error predicates (such as
`isEnclavaNotEligibleError` or `isEnclavaPrewriteError`) rather than `instanceof`
when recognizing errors across entrypoints. `EnclavaNotEligibleError` reports
an origin selection or eligibility problem, not a failed TLS appraisal.

### What attestation protects

In `auto` and `required`, an origin that publishes an enclave claim requires a
`PASS` bound to the TLS peer's SPKI before writing inference (including streaming) or `/v1/wallet/info`,
`/v1/wallet/topup`, or `/v1/wallet/refund` requests. The sensitive request is
sent on that same socket. Sensitive provider calls do not follow redirects,
including when the initial provider is unpinned: a redirect must never
forward the prompt or replay a payment outside the selected transport.
Configure the final canonical endpoint rather than a redirecting alias.
The transport keeps a PASS reuse cache keyed by **origin, signed listing id and
the peer TLS key (SPKI)**, so the proof fetch and WASM appraisal happen once per
channel rather than once per request. `ttlMs` defaults to 30 s (capped at 300 s)
and `0` disables reuse, forcing a fresh proof and appraisal for every request.
A hit means "a PASS for this origin, listing, signer and TLS key was observed
within `ttlMs`"; it does **not** claim these proof bytes were just appraised, so
response metadata records the cached appraisal's `bundle_sha256` and
`policy_sha256`. The listing id is re-read and the authorizing release is
re-resolved from the store before every write on both paths, so a release that
expires, is withdrawn or is superseded inside the window still refuses the
write. `failureTtlMs` (default 5 s, `0` disables) backs off a rejected or
inconclusive verdict without fetching again. A separate hold applies only when
a fresh proof is needed: 10 s for connection failures, 15 s for timeouts or
HTTP 408/5xx. After bounded retries, a 429 honors `Retry-After` (1–60 s,
default 15 s). The hold is per origin within a transport, shared across modes.
It neither marks the provider down nor permits unverified inference. A synchronous WASM appraisal can block the Node event loop even when
over budget.

**Residual risk of the reuse window.** Within `ttlMs`, a deployment that changes
image or measurement while keeping the same TLS key is not re-appraised; that is
what an attestation TTL means. Pre-write revalidation only proves the signed
release that authorized the PASS is still current, not that the running host
still matches it. Use `ttlMs: 0` where every request must be independently
appraised.

This protects the outbound request to a node serving the approved release, not its upstream
model vendor, traffic metadata (e.g. TLS SNI), or a malicious pinned image.
Public reads (`/v1/info`, `/v1/models`, `/v1/models/paths`, and
`/v1/models/paths/model?model_id=…`) omit credentials and are not attested.
The per-model lookup exposes the model ID in the query. These responses can
influence provider ranking, advertised model-path selectors, deposit sizing,
or choice among funded mints; they can also prevent routing altogether. Mint
I/O itself is outside the provider TLS gate. If catalog and mint integrity are
required, do not treat these reads as trusted payment policy.

Removing per-request X-Cashu did not remove the outgoing-token ledger or
bootstrap/top-up recovery. Creating a local bootstrap token can precede the
appraisal of its wallet connection. A typed pre-write failure means nothing
sensitive was sent on **that request**; it does not undo earlier wallet calls.
After a request is submitted, a timeout or lost response can be ambiguous:
do not replay a chargeable action solely because no response was received,
and retain unresolved refund/recovery state. A gated refund is not guaranteed
recovery. An unrecovered, possibly submitted top-up raises
`ProviderTopUpUnresolvedError` and blocks another automatic deposit to the
same provider. The built-in store distinguishes unsent top-ups (recover
from the mint without blocking new deposits), possibly submitted top-ups
(recover from the mint while funding stays blocked), and settled top-ups
whose ledger deletion needs to be retried (cleanup only, no new mint receive).
Custom `StorageAdapter`s need `setXcashuTopUpState`, persisted
`XCashuTokenEntry.topUpState`, and `flush()` for equivalent restart protection.
Do not clear a pending marker merely because the client timed out. If the
provider did credit a deposit but its reply was lost, the mint cannot return
those spent proofs. The SDK cannot infer settlement of a specific deposit from
an aggregate key balance. Once you have independently confirmed the exact
deposit settled, use
`await client.getBalanceManager().reconcileSettledTopUp(baseUrl, token)` to
remove its record, flush storage, and release the funding block on that client.
Until then the quarantine can persist indefinitely.

On an SDK response, `response.attestation` optionally carries the locally
recorded `bundle_sha256`, `policy_sha256`, `channel_spki_sha256`, and the
signed `release_id` and `listing_id`. The SDK
also records them on the usage row when usage is tracked. These are not
provider-supplied headers; pin and retain independent appraisal evidence if
needed for audits. Consume/forward the response body before awaiting the
optional `response.finalize()` accounting hook.

### Per-request accounting and logging

A shared client can keep each request's accounting and application logs
separate. Set optional `sessionId` and `logger` on `client.routeRequest`,
`routeRequests`, or `fetchAIResponse` options. `sessionId` labels the local
usage row (for example, for `aggregate({ groupBy: "sessionId" })`); it does
not set an upstream session header. Without it, the row has no session label.
The client uses its configured usage tracking driver (or the SDK default).
A per-call `logger` does not replace the client's default logger: requests
without an override use the client logger, or `deps.logger` for the
`fetchAIResponse` helper. These options do not change Enclava policy.

### Verifier distribution and browser support

The SDK ships the [Enclava v0.1.22 verifier](vendor/enclava/README.md).
It is loaded on demand, not downloaded from the provider. The verifier
implementation is independent of the approved image version: an image update
requires a new image release, not a new binary for every image. The signed
release uses the v2 wire format; the generated verifier policy is `enclava-trust-policy-v1`.

Browser applications can use the proof helpers from `@routstr/sdk/enclava`.
Running the verifier in a browser does not attest a browser `fetch`: ordinary
browser JavaScript cannot observe the peer TLS key to satisfy a channel-bound
policy. The Node/Bun attested transport is not exported by this proof-only
entrypoint.

### Portable release contract: one team signature, many node operators

| Authority | Inputs |
| --- | --- |
| Routstr team, signed kind `8428` | Exact image digest, SNP measurement, platform release/runtime, sidecar image digests, Enclava platform signer, exact CI builder run, optional expiry. |
| Node operator, signed kind `38421` | Pinned listing coordinate, `u` origin, the enclave scheme (no release reference), and **the operator’s own** Enclava org ID, app ID and org keyring SHA-256 for this origin. These constrain the live proof to match the signed listing; the Routstr team does not approve or vouch for a tenant. |
| Routstr SDK | AMD Genoa ARK, component-wise minimum TCB, CRL age limit, SNP guest-policy mask (DEBUG off), Sigstore public-good roots and Routstr workflow identity, mandatory checks and TLS channel binding. Changing these requires a reviewed SDK update. |
| Node's live proof | Evidence, **never** the source of expected keys, measurements or other authorization inputs. |

**Publisher wire format.** Regular kind `8428`, `tags: []`, `content` is a JSON string containing *exactly* this object (placeholders, not production values):

```json
{
  "schema": "routstr.enclava-image-release.v2",
  "scheme": "enclava-tee",
  "image": "ghcr.io/routstr/core@sha256:<64 lowercase hex>",
  "image_digest": "sha256:<same 64 lowercase hex>",
  "platform": {
    "measurement": "<96 lowercase hex>",
    "runtime_class": "kata-qemu-snp",
    "platform_release_version": "<approved platform version>",
    "attestation_proxy_digest": "sha256:<64 lowercase hex>",
    "caddy_digest": "sha256:<64 lowercase hex>",
    "policy_signing_pubkey": "<64 lowercase hex>",
    "provenance_builder_id": "https://github.com/Routstr/routstr-core/actions/runs/1234/attempts/1"
  },
  "not_after": 1893456000
}
```

Only `not_after` is optional: nonnegative integer Unix seconds through year 9999 (no milliseconds, strings, fractions or exponents). At `now >= not_after` the release is unusable, including when expiry falls during appraisal. Expiry has no grace period and depends on a trustworthy client clock. Publishing a replacement is **not revocation**: an older team approval can remain eligible until its expiry (indefinitely if omitted). No minimum-epoch/rollback rule is implemented.

**Node publisher wire format.** The operator includes both tags in the **same signed `38421`** listing, alongside its usual `d` identifier and `u` origin:

```text
["attestation", "enclava-tee", canonicalOrigin]
["enclava-node-v1", canonicalOrigin, organizationId, applicationId, orgKeyringSha256]
```

The attestation tag is exactly these three elements. A listing no longer names
a release: the client resolves one from the image digest and SNP measurement in the proof.
The legacy four-element tag (with a release id) is refused. Exactly one node
tuple per selected origin; no extra tuple elements. Use the canonical HTTPS origin, lowercase hyphenated org/app UUIDs, and the 64-character lowercase hex SHA-256 fingerprint of the canonical org keyring (not the Nostr signing pubkey). The operator obtains those values from its own Enclava deployment. A tuple for another origin cannot be borrowed. The SDK never fills absent values from the proof. No `deploy_id` is required.

**Migration.** CI prepares the v2 event using approved platform facts and the build's actual provenance. The Routstr team signs **once per image/profile, not once per node**. Each operator publishes its own `enclava-node-v1` tuple, not a release ID, digest or publisher key; no listing change is needed for a new team signature. Priming pages the release signer's kind-`8428` events so request-time resolution is store-only. Older four-field v1 releases and listings without the tuple fail closed. Replacing the deployment under the same app/keyring and release needs no signature change. If the org/app/keyring changes, the operator updates its listing without requesting a new team signature.

**Release discovery bounds.** Each prime scans each relay independently in pages
of 50. Page boundaries include the oldest second already read; when that second
fills a page, the limit widens to 100, 200, then 400 instead of skipping events.
Each relay has a budget of 24 pages and 10 seconds per prime. A partial scan
retains verified records and is retried from the newest page on the next prime.
A budget limit, saturated timestamp or relay withholding history can still leave
an older approval undiscovered. Request-time selection checks all stored releases
from the release signer without a 50-record cutoff and fails closed on a miss.

**Verification.** The bundled v0.1.22 verifier checks the org/app identity and verifies descriptor signatures under the **operator-listed keyring**. Independently, the **team-approved platform signer**, image digest, platform facts, and the SDK’s mandatory checks still have to match. A node cannot authorize a different image, sidecar or platform signer by putting it in a listing. One archived production capture passed all 27 WASM checks when replayed at its capture time. Two-node and transport tests use synthetic signed events; this is not a live attestation of either node.

**Release selection.** Before sending a sensitive request, read the image digest
from `workload_artifacts_json.descriptor_payload.image_digest` and the 48-byte
launch measurement from the binary `snp_report`. These are **unverified lookup
hints**, not trusted expectations. Among the release signer's stored, non-expired
approvals for that repository and **both** values, select the newest (lowest
event ID breaks a tie). Two measurements for the same image can have distinct
approvals. No match means no write; resolution itself never contacts relays.
Compose the verifier policy from the signed release, node listing and SDK rules,
then appraise these exact proof bytes on the request's TLS peer key. The verifier
must authenticate both the approved image and the hardware measurement. A
transport that fetched the proof itself may reuse a PASS for the same listing
and peer key within `ttlMs` (see "What attestation protects"); proof-only callers
passing their own bundle always appraise it.

**Readiness.** `checkEnclavaPinListing` (formerly `checkEnclavaPinIdentity`)
checks only that a policy-admitted signed listing with a valid
`enclava-node-v1` claim is stored for the origin (its coordinate is derived from
the event). Pass `"attested"` as the third argument to apply the `required`
policy, where a valid claim is enough and the live proof decides. It cannot
verify a release, because the digest is only known at request time, and it
performs no I/O, no expiry check and no appraisal. Release expiry is enforced
when the release is resolved for a request and again immediately before the paid
write. `policy_sha256` hashes the exact **effective** policy bytes (including
the lossless u64 mask), not the `8428` content. Retain the listing, release and
SDK version to reproduce it.

**Cold priming.** A transport with no pin list primes an origin once, on its
first request, and remembers that it did. Readiness no longer infers "priming
ran" from the presence of *any* kind-`8428`: only an unexpired
`routstr.enclava-image-release.v2` can authorize a proof, so a store holding
just a legacy v1 record primes again instead of skipping the fetch that would
obtain v2. When nothing the release signer published could authorize a proof,
readiness fails with code `ENCLAVA_RELEASE_UNAUTHORIZABLE`; a valid release that
merely names a different image or measurement fails at resolution with
`ENCLAVA_RELEASE_NOT_FOUND`. The two are deliberately distinguishable: one is
about the evidence the client holds, the other about the image the node runs.

## Exponential model cooldowns

Model/provider and pinned upstream-path/provider failures immediately trigger a
10-second cooldown. Consecutive failures double the duration (10, 20, 40, 80,
160, 320 seconds), capped at 10 minutes. Expiry allows another attempt but keeps
the failure streak; a successful model HTTP response resets only its matching
scope. Streaming responses count as successful when their HTTP headers arrive;
midstream errors do not currently affect streaks.

Streaks and cooldown deadlines persist with the SDK store. Older stored cooldowns
retain their original 210-second expiry. Provider-wide network/mint failures keep
the existing two-strike, 210-second policy. Errors excluded from cooldown tracking
remain excluded.

For direct `ProviderManager` users, `recordSuccess()` resets the exact scope.
`removeFromCooldown()` and `clearCooldowns()` only unblock attempts; use
`clearFailureHistory()` to reset failure streaks without removing active cooldowns.

## Tests

SDK unit tests live in `sdk/__tests__` and are run with Vitest.

- `sdk/__tests__/storageStore.test.ts` covers baseUrl normalization and token storage behaviors.
- `sdk/__tests__/providerManagerPricing.test.ts` covers provider price ranking and model id normalization.
- `sdk/__tests__/cashuSpender.test.ts` covers validation and insufficient balance handling.
- `sdk/__tests__/balanceManager.test.ts` covers refund/top-up validation and early returns.

Run:

```bash
npm run test:sdk
```

## Credential persistence and recovery

With the built-in storage adapter, API-key requests wait for credential writes
before using either a new or reused key. Top-ups persist their outgoing token
before POSTing. `flush()` waits for **all** tracked credential categories (API
keys, child keys, xcashu tokens, cached receive tokens); a failure in any category
can therefore block payment. Failed writes are retried from current memory on a
later flush. Drivers must apply writes in submission order.

SQLite, Bun SQLite, localStorage and IndexedDB report critical credential-write
failures instead of silently discarding them. Noncritical cache writes remain
best-effort where supported. In SSR/server environments, select a server storage
driver: credential writes using unavailable localStorage now reject. A memory
store is not durable across process restarts.

Wallet adapters can accept `sendToken`'s optional fourth argument, `persistToken`.
They must await it **before relinquishing their own recoverable copy**, and retain
that copy if it rejects. Existing adapters ignoring this argument retain a crash
window between wallet send and SDK persistence; invoking the callback only after
irreversibly sending does not close that window. Custom storage adapters without
`flush()` likewise do not provide the persistence barrier.

Failed top-ups remain in `xcashuTokens`, not also in `cachedReceiveTokens`.
Initialization removes legacy cached-receive duplicates in memory when their
original tokens already have xcashu records, then schedules a tracked cleanup
write. A failed cleanup does not stop startup: a subsequent `flush()` retries
the hydrated value, and payments remain blocked until persistence succeeds.

The `xcashuTokens` list is the outgoing-token ledger. It holds temporary wallet
handover copies and top-up tokens, plus provider IOUs left by older clients that
used the removed per-request `X-Cashu` mode. **The client does not automatically
sweep this list.** Use `client.getCashuSpender().refundXcashuTokens(mintUrl)`
for the ledger, `client.getCashuSpender().recoverCachedReceiveTokens()` for
already-cached payouts, and `client.getCashuSpender().refundProviders(mintUrl)`
for API keys. Take the spender from the already-configured client so it keeps
that client's transport.
**Pins are per client, not a policy persisted in the credential store.**
Do not run recovery sweeps concurrently with active payments. Alternate-mint
top-up retries require successful recovery of the first token.

### Nostr model ID mapping snapshots

Model aliases are resolved using signed kind `38426` events with the `d` tag
`model-id-mappings`, published by `routstrModelsPubkey` (falling back to
`routstrPubkey`). Content is a complete snapshot:

```json
{"mappings":{"provider-native-id":"canonical-model-id"}}
```

An empty snapshot clears mappings. Invalid snapshots are ignored; bundled
mappings are used until a valid snapshot is available. Both built-in discovery
adapters persist the accepted signed event through `StorageDriver`, even without
SQLite event persistence, and restore its mapping projection on startup. Older
relay events cannot replace it. Changing the configured author discards the old
projection and queries the newly configured author.

**Custom adapter migration:** `DiscoveryAdapter` now requires
`getModelIdMappings`, `setModelIdMappings` (accepting `null` to clear the projection),
`getModelIdMappingsEvent`, and `setModelIdMappingsEvent`. Persist the signed event
and retain the parsed projection for synchronous routing. Missing methods produce
an explicit initialization error rather than silently retaining static mappings.

### Curated image-model recommendations

Image models are recommended (not restricted) by a signed kind `38423` event
with the `d` tag `routstr-image-models`, published by
`routstrImageModelsPubkey` (default: routstr's image curation key):

```json
{"models":["best-image-model","cheaper-image-model"],"groups":[{"name":"Best","models":["best-image-model"]}]}
```

`fetchImageModelCuration()` returns the newest accepted snapshot as
`{ models, groups }` in the published order — best first — and caches it for
`cacheTTL`. `models` is the ranking; `groups` only labels those ids for display.
Malformed content or an unknown author is ignored and the last good snapshot is
kept (an empty list on a fresh install). `refreshNostrEvents()` fetches this
address alongside the other discovery kinds. The four optional
`DiscoveryAdapter` methods (`get/setImageModelCuration`,
`get/setImageModelCurationLastUpdate`) persist the snapshot; without them the
event store still serves it within the query TTL. Nothing here limits routing:
every image model a provider advertises stays requestable.

### Nostr model-path policy snapshots

With `autoModelPath: true`, routing uses signed kind `38427` events, `d` tag
`model-path-whitelist`, authored by `routstrModelsPubkey` (or `routstrPubkey`). Content
is a complete replacement, for example:

```json
{"version":1,"models":{"canonical-model-id":{"routes":[{"url":"https://upstream.example/v1"}],"nodes":["https://node.example"]}}}
```

An entry may also be `{"unpinned": true}`: that model gets no whitelist entry at
all and routes on the ordinary price ranking, as if it were never curated. It
matters in the local tier, where omitting a model means "the advertiser decides".

This is a **routing preference, not an egress control**: when no listed node or route
is usable, the request degrades to the ordinary price ranking and the node picks its own
upstream. The policy shapes which routes the SDK prefers; it does not fence traffic.

Ranking is **route-major**: each advertised whitelisted route is a candidate, ordered by
its own warm-basket cost, so a cheaper route on another node outranks an expensive route
on the cheapest node. Route order only breaks exact ties within a node. Optional `nodes`
restricts/prioritizes the enabled discovered set and supplies the tiebreak between
equal-cost routes; omitted or empty means any eligible node advertising a matching route
and ties fall back to URL order. Only the target node's verbatim advertised selector is
sent. Forcing a provider keeps requests on that provider, whether auto-pinning succeeds
or not. Automatic pins require usable route-specific prompt and completion prices
(zero is valid). Routes with missing or invalid pricing are skipped; model-level
pricing is never substituted. If none remain, selection falls back unpinned.

`{"models":{}}` is a persistent kill switch. A missing/null policy also means no
automatic route preferences: there is no built-in policy, including on fresh offline
installs or after an author/trust reset. Invalid events or relay outages retain the last good
policy. Accepted signed evidence prevents older relay events rolling policy back.
Mappings are hydrated before whitelist validation; mapping-induced collisions retain
the last accepted projection and signed high-water mark, including across restarts.
Routing reads the snapshot synchronously; only bootstrap/refresh accesses relays.

**Breaking custom adapter migration:** implement `getModelPathWhitelist`,
`setModelPathWhitelist`, `getModelPathWhitelistEvent`, and `setModelPathWhitelistEvent`.
Both setters accept `null` for author/trust purges. Persist the JSON-safe policy record
and signed event (including an empty policy), not just a timestamp. Optionally implement
`getModelPathWhitelistLastUpdate` / `setModelPathWhitelistLastUpdate` for cache TTLs.
Missing required methods cause an explicit `ModelManager` initialization error. Both
built-in adapters implement this persistence. Legacy `DEEPSEEK_*` exports and DeepSeek
resolver wrappers remain explicit-selector compatibility APIs, not runtime policy accessors.

### Provider session headers

`routeRequest` and `routeRequests` forward caller-supplied `x-session-id`,
`session-id`, `session_id`, `x-session-affinity`, `x-opencode-session`, and
`x-client-request-id` to the selected Routstr provider. Header names are matched
case-insensitively, and the same values are sent on retry and provider failover.
Only supply identifiers you intend providers to see. This does not enable
arbitrary header forwarding: caller credentials and cookies are not forwarded,
and the SDK still attaches the selected provider's own payment credential.

A value that cannot be sent as an HTTP header — non-Latin-1 characters,
CR/LF/NUL, or empty — is dropped with a warning rather than failing the request.
Zero-length and unusable hints carry no affinity, and a rejected value must not
fail a request that is otherwise valid. Distinct spellings are sent as distinct
headers: the caller chose the spelling and the node applies its own precedence.

### Local identity precedence for discovery policy

A client that holds an nsec can publish and prefer its **own** signed discovery
policy instead of only reading the advertiser's. This is opt-in: leave
`identityPubkey` unset and every read, filter and cache key is unchanged.

```ts
const manager = new ModelManager(adapter, {
  eventStore,
  routstrModelsPubkey,           // the advertiser you normally trust
  identityPubkey: myPubkey,      // your own npub
  identitySigner: template => finalizeEvent(template, mySecretKey),
}, { eventStore });
```

Applies to kind `38427` (model-path whitelist) only — the one kind with both a
writer and a reader. Kind `38425` is excluded because provider enable/disable
already has a first-class local override. Kinds `38423` (curated models) and
`38426` (model-id mappings) are excluded because nothing can write a local
version of them — see the note below.

- **Local wins per model.** Your whitelist overrides the advertiser only for
  models it names (including mappings/aliases of those models). The other models
  continue to use the advertiser's whitelist. An entry of `{"unpinned": true}`
  turns the advertiser's curation off for that model instead, routing it on
  plain price order; omitting the model cannot express that, because omission
  means "the advertiser decides". Each tier tracks its own latest signed
  document. `setModelPathWhitelistFromIdentity({})` clears the local document
  and falls back to the advertiser, or to no whitelist if none exists.
  Both bundled adapters retain both signed documents across restarts. Custom
  adapters can opt in with `getModelPathWhitelistEvents` and
  `setModelPathWhitelistEvents`.
- **The local tier is store-read only.** Relay queries stay author-scoped, so a local
  preference never depends on relay availability and is not published by the act
  of setting it.
- **Trust is explicit, not inferred.** An unknown author is still rejected. Naming
  a pubkey you hold no key for grants nothing, because stored events must verify.

```ts
await manager.setModelPathWhitelistFromIdentity({ /* models */ }); // local only
await manager.setModelPathWhitelistFromIdentity(
  { "model-a": { routes: [/* ... */] }, "model-b": { unpinned: true } },
  { merge: true, remove: ["model-c"] },  // edit one model, keep the rest
);
await manager.publishModelPathWhitelist(); // separate, explicit
manager.getLocalModelPathDocument();   // your tier, including opt-outs
manager.getLocalModelPathWhitelist();  // your tier's policies only
manager.getModelPathWhitelist();       // effective merged view
manager.getModelPathPolicySource(id);  // "local" | "unpinned" | "nostr" | "none"
```

`setModelPathWhitelistFromIdentity` signs with `identitySigner`, validates the
document with the same parser the advertiser's event goes through, and rejects a
signer whose event does not verify against `identityPubkey` before anything
reaches the store. `remove` is only meaningful together with `merge` — the
entries it preserves are the ones a replacement would drop — so a call that
passes `remove` without `merge: true` is rejected instead of clearing every
local entry.

**Kinds `38423` (curated models) and `38426` (model-id mappings) are not
identity-widened.** `identitySigner` only signs 38427, so no local document of
those kinds can be written through the public API, and the advertised version is
always authoritative. This also avoids a hand-written local document pinning the
table against every later advertiser update, since precedence outranks newness.
Precedence for both lands with writers in a separate change.

### Request lifecycle diagnostics

Inference routing now exposes an SDK lifecycle UUID separately from node and
upstream response IDs, with persistent request/attempt/event traces. See
[request lifecycle tracking](./REQUEST_LIFECYCLE.md) for driver setup, daemon
integration, retention, privacy, streaming finalization, and usage compatibility.

### Structured core payment errors

`parseCoreError(body, status, requestId?)` supports both the canonical top-level
`error` and its `detail.error` mirror, plus older string/flat `detail` responses.
For new core HTTP 402 responses it exposes validated non-negative integer
`requiredMsats`, `availableMsats`, `shortfallMsats`, optional `reservedMsats`,
`model`, `unit`, and the unmodified `pricing` audit trail. Header request IDs
retain precedence over `request_id` in the body.

```ts
import { parseCoreError, isPaymentRequiredError } from "@routstr/sdk";

const parsed = parseCoreError(bodyText, response.status);
if (isPaymentRequiredError(parsed)) {
  console.log(parsed.requiredMsats / 1000, "sats required", parsed.pricing);
}
```

The guard requires a local balance discriminator, status 402, `unit: "msat"`,
and all three canonical amounts. Old flat X-Cashu errors may expose only
`requiredMsats`; missing balances are never invented. Old-node English balance
messages remain a deprecated compatibility fallback only when structured details
are absent. Structured numbers always take precedence over message text.

Automatic API-key 402 funding uses the node's structured requirement instead of
cached model pricing, while still checking the key's **current** available balance
before depositing. Upstream-provider 402s and spending-limit errors do not authorize
top-ups. `toInsufficientBalanceError(parsed)` converts complete local balances into
the existing error's **satoshi** units; `error.parsedError` retains millisatoshi
amounts, pricing, and request context. Retry and provider-failover limits are unchanged.

### Explicit Lightning provider payments

`LightningPayments` is exported from the root and wallet entrypoints. It does not
pay invoices by itself; automatic funding is described below:

```ts
const lightning = new LightningPayments();
const invoice = await lightning.createInvoice({
  baseUrl: providerUrl, amountSats: 100, purpose: "topup", apiKey: "sk-...",
});
// Persist invoice.invoice_id and invoice.bolt11 securely BEFORE external payment.
const status = await lightning.getInvoiceStatus(providerUrl, invoice.invoice_id);
if (status.status === "paid") {
  await lightning.acceptPaidInvoice(providerUrl, status, storageAdapter);
}
const refund = await lightning.refundToLightning(providerUrl, "sk-...", "alice@example.com");
```

Use `purpose: "create"` without an API key for first-time funding. `createInvoice`
checks that both the provider response and the encoded BOLT11 specify the exact
requested amount. Use `recoverInvoice(providerUrl, bolt11)` to recover a lost
status response. Status and recovery credentials can reveal the new API key;
treat them as secrets. A paid top-up status has `api_key: null` (the caller
already holds the key), so
`getInvoiceStatus` / `recoverInvoice` accept a missing key and top-up settlement
refreshes the stored key with `refreshKeyBalance`; `acceptPaidInvoice` still
requires a canonical key for a paid create invoice.
`acceptPaidInvoice` refuses to overwrite a different local provider key and
refreshes the actual millisat balance instead of adding invoice value locally.
`refreshKeyBalance` refreshes an existing key after a confirmed payout.

These operations require canonical `sk-` keys (not Cashu bootstrap tokens) for
top-up/refund and do not retry mutating requests or follow redirects. Unsupported
v2 endpoints fail explicitly. Persist pending operations in the application and
coordinate with active requests/refunds/top-ups. An ambiguous payout must remain
recoverable; do not delete the credential or assume a timeout means funds did not
move. Refund results preserve provider claim IDs/statuses; `LightningPaymentError`
preserves the HTTP status and structured detail for reconciliation. The returned
refund amount is gross debited balance, not necessarily net Lightning proceeds.

A `WalletAdapter` may also implement the optional `sendBolt11(invoice,
options?)` to pay a BOLT11 as a Cashu melt (NUT-05) from its active mint. It is
how a provider key can be funded over Lightning when no Cashu token reaches the
node; the SDK automatic funding paths use it when Cashu funding reports
`fundingUnavailable`, and an adapter without Lightning capability simply leaves
it out. One call is one attempt: a melt needs inputs
covering the invoice amount plus the mint's NUT-05 fee reserve plus input fees,
so the wallet needs more than the invoice, and `options.maxFee` refuses a quote
whose reserve is higher before anything is melted. If `options.expectedAmountSats`
is provided, the adapter must refuse a prepared quote whose amount, converted
to sats, differs from that authorized amount.

A melt is settled when the mint reports the quote `PAID`, so `state: "paid"`
carries the `mintUrl`, `quoteId`, `amount` and `unit` the payment is reconciled
by, plus the effective `feePaid` and any NUT-08 change. A preimage is included
when the mint supplies one; many do not, and its absence is not evidence that
the payment failed. `state: "pending"` means a `PENDING` quote or an unknown
outcome (including unconfirmed release of reserved proofs): confirm with
`getInvoiceStatus` or `recoverInvoice` and never re-pay.
`state: "failed"` means the quote ended `UNPAID` and the wallet reclaimed the
proofs, so another mint or funding path is safe.

`LightningFunding` is the coordinator that combines those pieces: it creates a
provider invoice (`purpose: "create"` or `"topup"`), pays it once through
`walletAdapter.sendBolt11` from the active mint when it can cover the amount
plus the fee reserve, otherwise from the next funded mint in descending balance
order (a pre-melt adapter refusal or definitive failed melt tries the next
mint with a fresh invoice; a pending melt never retries), confirms settlement
with the provider, and stores the new key (`create`) or refreshes the existing
key's balance (`topup`). Automatic funding sizes its deposit proportionally:
the total provider-key target is capped at 3× the request price, aims for 20%
of the chosen mint's spendable balance after an amount-scaled Lightning fee
reserve (used as the `sendBolt11` cap), and still honours the request minimum
and the 7-sat node minimum. Before marking or dispatching a melt, it rechecks the
BOLT11 against the authorized amount and passes that amount as
`expectedAmountSats`. Each new payment uses an invoice created for that request,
even if an earlier request authorized the same amount. An abort before dispatch
or a definitive pre-melt refusal leaves no invoice to retry. Stored records are
for recovery only: the coordinator checks legacy records with the provider,
discards unpaid, never-dispatched invoices and reconciles paid or settling ones
even past local expiry. An inconclusive lookup blocks a new Lightning payment.
Recovery records live in the SDK
store (`SDK_STORAGE_KEYS.LIGHTNING_INVOICES`, bound to `StorageAdapter`'s optional
`getLightningInvoices` / `addLightningInvoice` / `updateLightningInvoice` /
`removeLightningInvoice` methods), and `paymentPendingAt` is persisted before a
melt is dispatched so an unresolved payment is never re-paid. `fund()` returns
`funded`, `pending` (same invoice, confirm later, never re-pay), `failed` or
`unavailable`; a paid create invoice never overwrites a different stored key.
Concurrent `fund()` calls for the same `(baseUrl, purpose)` on one coordinator
share an in-flight run; separate coordinator instances need call-site
serialization. `create` refuses with `unavailable("key-already-stored")` if a
provider key is already stored instead of paying for a key it cannot accept,
and top-up refuses a key with an unresolved refund (`unavailable("refund-pending")`).
Top-up invoices are bound to the key they credit; a fresh record for a replaced
key is dropped, and a dispatched melt is never re-paid and is retired only when
the provider reports an authoritative terminal unpaid status. Results embed the
provider `invoice` (`bolt11`, `payment_hash`), so treat them as secrets. It is
exported from the wallet and root entrypoints and used automatically by
`BalanceManager` (top-ups) and `RoutstrClient` (creates). A throttled node or an
open/pending Lightning invoice blocks provider failover, and open pending
invoices are reconciled before new Cashu funding. Both paths route Lightning HTTP
through the same `providerFetch(baseUrl, mode)` transport as wallet/inference
traffic, and `sendBolt11` is serialized with other wallet sends.
