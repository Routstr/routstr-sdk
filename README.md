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

## Require Enclava attestation (Node.js and Bun)

Use `NodeRoutstrClient` from `@routstr/sdk/node` with independently selected
trust pins and the **same** `ModelManager` and discovery adapter used for
normal routing. The browser/base client cannot inspect a TLS peer key and
cannot use these pins. The transport needs a Node-compatible `node:https` /
`node:tls` surface (peer-certificate access, `disableRenegotiation`, and an
`Agent` whose `createConnection` can be pinned to one socket); Node has it and
so does Bun (verified on Bun 1.4). Deno, browsers and workers are refused when
the transport is constructed. The [typed Node example](examples/enclava-node.ts)
shows how to verify local verifier artifacts and prepare the client. Importing
the example does not contact a provider or spend funds.

1. Pin the canonical HTTPS origin (no path or trailing slash), the full
   `38421:<hex node pubkey>:<d>` coordinate, the kind `8428` release signer's
   hex pubkey, the GHCR image repository, and a local policy with one expected
   image digest and mandatory TLS channel binding. Configure the trusted review
   signer on the shared manager if not using the default. An enabled review
   must match the pinned node's pubkey; another node's review at that URL is
   not enough. An explicit manual enable (`setManuallyEnabledProviders`) is the
   operator's own trust decision and can stand in for a missing or disabled
   review label; a later negative review still blocks.
2. Bootstrap providers and fetch models normally. Trust pins are **not** a
   provider registry. Call `await client.primeEnclavaProviders()` before
   routing and inspect each entry of the returned map (per-origin fulfilled or
   rejected results). As part of discovery refresh, prime again; pass `true`
   to force a refresh. Request-time identity checks use loaded discovery state,
   not relays. Priming signed listings and reviews is **not** TLS appraisal.
3. Pass `teeRequired: true` and the prepared `client` when using the routing
   helpers. Supply the same `modelManager` to avoid a second bootstrap.
   `teeRequired: true` never selects or fails over to a non-pinned origin.
   Without the flag, matching pinned origins are still gated, but ordinary
   providers are eligible. An explicitly forced provider is not a failover
   pool.

Configured origins require a `PASS` bound to the TLS peer's SPKI before
writing inference (including streaming) or `/v1/wallet/info`,
`/v1/wallet/topup`, or `/v1/wallet/refund` requests. The sensitive request is
sent on that same socket. Sensitive provider calls do not follow redirects,
including when the initial provider is unpinned: a redirect must never
forward the prompt or replay a payment outside the selected transport.
Configure the final canonical endpoint rather than a redirecting alias. Concurrent requests
with the same pins and peer key can share an in-flight appraisal, without
one caller's cancellation aborting it for others. A `PASS` is reused for at
most `ttlMs` (default 30 s, `0` disables, capped at 300 s), and only after the
same local verifier also returns `PASS` at the end of that window and the new
socket presents the same SPKI. Proof-endpoint 429s are retried with bounded
backoff and are never negatively cached. The first request after a miss pays
for the extra oracle appraisal; a synchronous WASM appraisal can block the
Node event loop even when over budget.

This protects the outbound request to the pinned deployment, not its upstream
model vendor, traffic metadata (e.g. TLS SNI), or a malicious pinned image.
Public reads (`/v1/info`, `/v1/models`, `/v1/models/paths`, and
`/v1/models/paths/model?model_id=…`) omit credentials and are not attested.
The per-model lookup exposes the model ID in the query. These responses can
influence provider ranking, advertised model-path selectors, deposit sizing,
or choice among funded mints; they can also prevent routing altogether. Mint
I/O itself is outside the provider TLS gate. If catalog and mint integrity are
required, do not treat these reads as trusted payment policy.

`enclavaMaxDepositSats` is a client-wide maximum **per automatic bootstrap or
top-up deposit** to a pinned origin, not a per-request, session, or wallet
budget. The default `0` disables new automatic deposits, not charges against
an existing provider balance. Use an isolated test wallet/balance when testing.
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
recorded `bundle_sha256`, `policy_sha256`, and `channel_spki_sha256`. The SDK
also records them on the usage row when usage is tracked. These are not
provider-supplied headers; pin and retain independent appraisal evidence if
needed for audits. Consume/forward the response body before awaiting the
optional `response.finalize()` accounting hook.

### Operate and re-pin

- Obtain the Enclava web verifier loader and matching WASM binary from the
  **same pinned** [`enclava-labs/cap` release](https://github.com/enclava-labs/cap/releases)
  (`enclava-verifier-web`), or build both from a reviewed revision. Verify
  provenance and independently approved hashes of both files before loading
  code. Keep them in a local directory that the provider and other untrusted
  users cannot modify. `createNodeEnclavaAppraiser` reads local WASM bytes;
  never fetch executable verifier files from the provider being verified.
- After a deployment/platform release, verify the new signed image provenance,
  expected deployment identity, measurement, runtime and platform release out
  of band. Verify the kind `8428` release is signed by the expected key, names
  the exact repository and digest, and is referenced by the pinned `38421`
  listing for that origin. Rebuild the policy using the verified values and
  re-appraise with a fresh challenge. Do not adopt a policy skeleton, origin,
  new coordinate, or signer merely because the live node advertises it.
- Treat an unexpected coordinate or signer change as an identity incident.
  A known redeploy or platform upgrade may require a reviewed policy re-pin
  even if the coordinate is unchanged. Replace the policy and reconstruct the
  client, refresh discovery, and prime again; never disable verification to
  restore service. The `EnclavaProviderPrewriteError` code can distinguish
  identity unavailable/mismatch, release-policy mismatch, and unverified
  channels. Inspect the cause before choosing a recovery action.

A live SDK check requires the canonical origin to serve
`/.well-known/confidential/proof-bundle`, the signed kind `38421` attestation
tuple and exact `8428` release on reachable relays, an enabled kind `38425`
review, a catalog entry for an available model, and a verified local policy and
verifier. The example's optional paid smoke also needs a configured mint and an
isolated, pre-funded provider key with enough balance for a small request.
Check HTTP success and the three local hashes, then consume the body and await
accounting. A standalone verifier PASS does not establish that SDK routing,
wallet operations, or streaming work against the deployment; no live SDK
verification is claimed here.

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
reaches the store.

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
pay invoices or change the default Cashu routing/top-up behavior:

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

Use `purpose: "create"` without an API key for first-time funding. Use
`recoverInvoice(providerUrl, bolt11)` to recover a lost status response. Status
and recovery credentials can reveal the new API key; treat them as secrets.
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
