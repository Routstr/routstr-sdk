# Changelog

## Unreleased

### A silent node yields to failover after 90 s, cooled for that model only

- The default response-headers (time to first byte) budget drops from 180 s to
  90 s. Across 9 145 measured attempts p50 TTFB was 4.9 s and p99 33.5 s, so
  90 s sits well above the healthy band while cutting a provider that accepts
  the connection and never answers at half the old budget. The attempt aborts,
  fails over to the next provider, and the silent scope is cooled so the retry
  does not pick it again — no caller abort has to arrive first for the node to
  be detected.
- A no-headers timeout now records a model-scoped (or pinned-path-scoped)
  failure instead of the provider-wide transport hold a socket failure earns,
  so the node's other models stay usable and the failing scope gets the
  exponential model-scoped cooldown. Attested dispatches that time out before
  headers use the same scope; genuine transport failures still cool the
  provider.
- `deadlines.ttfbMs` still overrides the per-request headers budget (0 disables
  it).

### A no-headers stall is triaged before it is blamed on the provider

A silence past the headers budget alone cannot tell a dead node from a healthy
node whose model route hung from the caller's own internet dropping — and blaming the provider
for the last case cooled every remaining provider for the model. A no-headers
timeout now runs two cheap probes (only after the stall expired, never on the
hot path): the failing node's own `GET /v1/models` and up to two independent
cached nodes. The verdict decides both the cooldown and whether failing over
is worth anything:

- `route` (node control endpoint answers): `ProviderManager.markStalled`
  records the new stall class — 5 min base, doubling to 30 min, model/path
  scoped, sharing the failure streak with ordinary scoped failures so an
  alternating HTTP error and stall escalates. Ten seconds did not outlive the
  stall it was detecting and let the next request pick the same node.
- `node` (an independent origin answers, the node's control endpoint does
  not): a provider-wide transport hold (the existing two-strike 25 min hold),
  not a model-scoped strike.
- `local` (no probed origin reachable): no cooldown at all and no failover
  through the remaining providers; the timeout surfaces to the caller.
- `unknown` (no independent origin to compare with): keeps the previous
  model-scoped record.

Triage only runs when the request bytes were confirmed submitted
(`PROVIDER_SUBMITTED` is now carried by the attested transport and the ambient
fetch), and the headers budget is re-armed at that point: a slow appraisal no
longer leaves a healthy node only a few seconds to answer. An already-aborted
signal is not stamped as submitted. A deadline that expired during Enclava
appraisal is not blamed on a model route. The Tinfoil dispatch path does not
carry the notifier, so its timeouts keep the previous record.

Probe details: candidates exclude manually disabled nodes and are ordered
fresh-first, up to three are probed, and `local` is only concluded when the
caller is known offline or at least two independent origins fail (a single
dead independent node is `unknown`). A `route` verdict returns as soon as the
failing node's control endpoint answers and cancels the sibling probes; probe
requests use `cache: "no-store"` and `redirect: "manual"`. On `local` the
normal status -1 recovery path still runs (e.g. bootstrap-token recovery) but
no cooldown is recorded and failover is skipped.

Scoped cooldowns are now last-resort candidates: when every provider for a
model is cooled on that scope, ranking returns them (ranked after fresh and
transport-held entries) instead of failing with "No providers found". The
ranking also honours the wallet's acceptable-mint filter, so a fresh provider
that cannot take the funded mint does not hide a cooled provider that can. A
reconnecting caller recovers on the next request, and its success clears the
scope via `recordSuccess`. Provider-wide hard cooldowns still exclude
absolutely.

## 0.6.4

### Manual Lightning payment API removed

`LightningPayments` is no longer exported, and its manual operations
(`acceptPaidInvoice`, `refundToLightning`) are removed. Provider-key Lightning
funding is automatic through `LightningFunding` (used by `BalanceManager` and
`RoutstrClient`): settlement stores a new provider key or refreshes the existing
key's balance internally. The shared `LightningFetcher`, `LightningInvoice`,
`LightningInvoiceStatus` and `LightningPaymentError` exports remain; no public
API accepts a manually paid invoice or refunds a key to a Lightning address.

### A relay that did not answer is not a verdict on an enclave

A merged relay query only completes with its slowest relay, and the evidence
flag reported `failed` whenever that stream did not settle — even when another
relay had just returned the listing. One hung relay therefore failed every live
address re-confirmation, which left `required` refusing every request while a
valid signed listing sat in the store, and the refusal only ever said "identity
is not ready".

- `getNostrEvents` reports `live-evidence` as soon as it received a matching
  event; `failed` now means nothing matched *and* the fetch did not finish, so a
  stalled relay can no longer turn received events into a timeout.
- Enclava identity refusals carry a code: `ENCLAVA_IDENTITY_UNCONFIRMED` (the
  relays were not readable — retry), `ENCLAVA_IDENTITY_WITHDRAWN`,
  `ENCLAVA_IDENTITY_NOT_FOUND` and `ENCLAVA_IDENTITY_UNREVIEWED`. An unconfirmed
  read surfaces as its own prewrite code instead of a generic
  `ENCLAVA_IDENTITY_UNAVAILABLE`, and the wrapped message names the reason.
- `assertReady` re-primes a latched origin that reads as unconfirmed, so one
  failed background pass no longer holds `required` closed until the next one
  happens to succeed.

### Curated image-model recommendations

`ModelManager.fetchImageModelCuration()` reads the kind 38423 document at
`d = routstr-image-models`, authored by the new `routstrImageModelsPubkey`
config (default: routstr's image curation key), and returns
`{ models, groups }` in the published order. The chat catalogue
(`routstr-21-models`) is a separate address with a separate author, so neither
document supersedes the other. `refreshNostrEvents()` fetches the new address
too, and the built-in discovery adapters persist the snapshot through four new
optional `DiscoveryAdapter` methods (`get/setImageModelCuration`,
`get/setImageModelCurationLastUpdate`). Malformed documents or an unknown
author keep the last accepted snapshot; the list only ranks image models and
never restricts routing.

### `auto` and `required` admit enclave origins by their signed claim

An origin that publishes an enclave listing is now admitted by its signed
listing and live appraisal in `auto` as well as `required`; a missing kind-38425
review label is not a refusal. Previously `auto` used the review-gated policy
for both inference and wallet traffic, so a claiming node with no review label
refused balance reads, top-ups and refunds — an existing balance could not be
recovered in `auto`.

- `createEnclavaTransport` reads the `attested` admission policy in every active
  mode (`auto`, `required`), so one entry and one appraisal per origin cover
  wallet and inference.
- `auto` re-admits a review-sync-disabled provider whose only issue is a
  missing positive label, scoped to origins the transport covers; plain
  providers keep the review gate. `off` is unchanged.
- A negative review label on any current claimant, an explicit manual disable, a
  discovery exclusion, a withdrawn listing and a failed proof still refuse the
  node in every mode.
- A wrapped `ENCLAVA_IDENTITY_UNAVAILABLE` now includes the underlying
  discovery refusal reason instead of only the generic message.
- `checkEnclavaPinListing` defaults to the `attested` policy to match.

### The automatic funding paths can now fall back to Lightning

`BalanceManager._topUpImpl` and `RoutstrClient._spendToken` call
`LightningFunding.fund()` when Cashu funding cannot assemble a deposit
(`fundingUnavailable` set) and the wallet adapter implements `sendBolt11`. When
the adapter has no Lightning capability, behavior is unchanged.

- **Top-up**: a funded Lightning top-up returns `TopUpResult.success` with the
  funded invoice amount; a pending Lightning invoice returns a failure carrying
  `lightningPending: true` and keeps `fundingUnavailable` (never marked as a
  cooldown). `unavailable`/`failed` results fall through to the original Cashu
  failure. One coordinator is cached per `BalanceManager` so its in-flight map
  is shared.
- **Create**: a funded Lightning create stores the new key and continues the
  normal flow; `unavailable`/`failed` propagates the original typed funding
  error. One coordinator is cached per `RoutstrClient`.
- **Throttled nodes fail over only after Lightning fails.** A
  `rate-limited-mint` funding failure stays on that node while Lightning may
  fund it; when the Lightning fallback is attempted and ends without an open
  invoice (`lightningFailed`), failover proceeds like any other funding
  shortfall. `no-compatible-mint` / `providerMintsShort` still fail over when
  Lightning is unavailable or failed, after trying Lightning first on a
  `sendBolt11`-capable adapter. An open/pending Lightning invoice blocks
  failover and second deposits until reconciled.
- Lightning provider traffic uses the caller's `providerFetch(baseUrl, mode)`
  (Enclava attested transport), `sendBolt11` is serialized with Cashu wallet
  sends, and open pending Lightning invoices are reconciled before new Cashu
  funding.

### A coordinator for funding provider keys over Lightning

`LightningFunding` orchestrates the provider-Lightning funding flow: when the
wallet adapter can pay a BOLT11, it creates a provider invoice for `create` or
`topup`, pays it once from the active mint via `WalletAdapter.sendBolt11`,
confirms settlement with the provider (`getInvoiceStatus`, falling back to
`recoverInvoice`), then stores the new provider key or refreshes the existing
key's balance. It is exported from the wallet and root entrypoints.

- **Payment recovery records persist in the SDK store.** `StorageAdapter` gains optional
  `getLightningInvoices`, `getLightningInvoicesForBaseUrl`,
  `addLightningInvoice`, `updateLightningInvoice` and `removeLightningInvoice`
  methods backed by `SdkStorageState.lightningInvoices`
  (`SDK_STORAGE_KEYS.LIGHTNING_INVOICES`, in `CREDENTIAL_KEYS`). Record `baseUrl`
  values are normalized on write and hydration; custom adapters without the
  methods still work, just without cross-restart recovery. `expiresAt` is the
  provider's `expires_at` in unix seconds.
- **One open invoice per `(baseUrl, purpose)`, never re-paid.**
  `paymentPendingAt` is written and flushed before a melt is dispatched.
  `fund()` returns `funded`, `pending` (same invoice; confirm later), `failed` or
  `unavailable` (`adapter-cannot-pay`, `no-active-mint`, `insufficient-balance`,
  `no-stored-key`, `key-already-stored`). A melt that says `paid` is confirmed
  with the provider before the key is stored or its balance refreshed; a
  `pending` melt is never re-paid. A new payment always requests a new invoice
  for the current authorized amount, even when the amount has not changed.
  Abort before dispatch and definitive pre-melt refusal discard the invoice.
- **Concurrency and stored keys are guarded.** Concurrent `fund()` calls for
  the same `(baseUrl, purpose)` on one coordinator share one in-flight run
  (separate instances need call-site serialization). `create` returns
  `unavailable("key-already-stored")` before creating or paying an invoice when
  a provider key already exists, so a payment is never burned against a key that
  cannot be accepted.
- **Refusals keep recovery possible.** A paid create invoice that conflicts with
  a different stored provider key returns `failed` and keeps the invoice record
  for recovery instead of overwriting the key. `maxFee` is passed through to
  `sendBolt11` unchanged; no default cap is invented. Result objects embed the
  provider `invoice` (`bolt11`, `payment_hash`); treat them as secrets. No
  invoice id, BOLT11 or API key is logged.
- **Provider is the settlement authority for dispatched melts.** Local
  `expiresAt` no longer deletes a dispatched melt record: both providers keep
  settling for 24 h past `expires_at`, and `settlement_pending` / `pending`
  mean the payment may still land. Only an authoritative terminal unpaid status
  retires the record, and `recoverInvoice` is tried before trusting `pending`
  past local expiry. Legacy records without a dispatch marker are never paid:
  unpaid invoices are discarded, paid or settling invoices are reconciled even
  after expiry, and unknown outcomes block new Lightning payments.
- **Top-up invoices are bound to their key.** `LightningInvoiceEntry` records
  `targetKeyFingerprint`; a fresh top-up for a replaced key is dropped instead
  of melting for the new one, and a paid melt for a key that is no longer stored
  never refreshes a different key or reports `funded`. `refundPendingAt`
  quarantines new top-up funding (`unavailable("refund-pending")`), while an
  already-dispatched melt may still settle. `maxFee` must be finite and
  non-negative; the new create key must flush before its recovery record is
  removed; an already-aborted joiner fails immediately.
- **Paid top-ups do not return an `api_key`.** Both providers return
  `api_key: null` for a paid top-up because the caller already holds the key.
  `getInvoiceStatus` / `recoverInvoice` validate `api_key` only when present;
  top-up settlement refreshes the stored key, while `create` settlement requires
  a canonical key and rejects a paid `create` invoice without one.

### A wallet adapter can pay a BOLT11

`WalletAdapter` gains an optional `sendBolt11(invoice, options?)` so a provider
key can be funded over Lightning when no Cashu token reaches the node. It melts
from the wallet's active mint — one attempt, no retries, no automatic top-up —
and the cost is at least the invoice amount plus the mint's NUT-05 `fee_reserve`
plus the input fees of the proofs it spends; `options.maxFee` refuses a quote
whose reserve is higher before anything is melted. When there is no active mint
the call throws `"No trusted mint available for Lightning payment"` instead of
choosing one silently.

- **Settlement is the quote state, not the preimage.** `state: "paid"` means
the mint reported the melt quote `PAID`. NUT-05 makes `payment_preimage`
nullable and some Lightning backends never expose one, so `preimage` is optional
and its absence is not evidence that the payment failed. The settled branch
carries `mintUrl`, `quoteId`, `amount` and `unit`, plus the effective `feePaid`
and `changeAmount` in that unit, so a paid melt can be reconciled with the mint
and with provider history without guessing.
- **Three outcomes.** `pending` covers a `PENDING` quote and an unknown outcome
(timeout, lost response): confirm with `getInvoiceStatus` / `recoverInvoice` and
never re-pay. `failed` means the quote ended `UNPAID` and the wallet reclaimed
the proofs, so no sats moved and another mint or funding path is safe. Only a
refusal that never produced a quote throws: invalid invoice, insufficient
balance, untrusted or unconfigured mint, or `maxFee` exceeded.
- **The signature is `(invoice, options?)`**, so a fee or cancellation option can
follow without another break. An adapter written against the earlier
`(invoice, mintUrl?)` shape must move the mint into `options.mintUrl`;
method-parameter bivariance can otherwise let it type-check while receiving an
object where a string is expected at runtime.
- **The member is optional**, so an adapter with no Lightning capability still
satisfies the interface; absence means the funding fallback does not exist
there. Nothing in the SDK calls it yet, so current Cashu routing and top-up
behavior is unchanged.

### One provider key can be funded from several mints

Automatic funding no longer gives up when no single mint holds enough sats.
`BalanceManager.planProviderFunding` snapshots the wallet and decides which
deposits fund the request; `plannedTopUp` executes them in order.

- **Combined sizing.** The 20% budget counts each eligible mint once, net of
  Lightning reserves, retaining the 1.4× floor and 3× cap on the preferred
  provider balance. Only split for a request shortfall, never for a buffer.
- **Rails combine.** Accepted mints are spent as Cashu first (no melt fee); the
  remainder is melted over Lightning from whatever mint can pay it, one pinned
  invoice per leg. Two mints that each hold part of the request now fund it as
  Cashu + Cashu, Cashu + Lightning, or Lightning + Lightning.
- **Pinned, and confirmed between legs.** Each leg is pinned to its mint
  (`pinnedMintUrl` on `topUp`/`createProviderToken`, `mintUrl` on
  `LightningFunding.fund`) so a stale snapshot cannot spend a mint the plan
  budgeted elsewhere. After every leg the provider's actual credit is read back
  before the next deposit, and a failing leg stops the run while keeping the
  credit already earned (`creditedSats` / `partial` on `TopUpResult`).
- **Fees are preflighted.** A configured
  `RoutstrClientConfig.lightningMaxFeeSats` is reserved on each paying mint and
  dispatched as `sendBolt11`'s `maxFee`, and it reaches every automatic melt —
  planned legs as well as the initial and fallback unpinned calls on create and
  top-up — so no automatic path can bypass the cap. Omitting it reserves
  3% of each invoice rounded up, with a minimum of 2 sats; an
  explicit `0` stays a real cap. A melt that leaves an open invoice stops
  funding (`lightningPending`), as before.
- **One source for the requirement beats a split.** When no mint can carry the
  preferred total, a single deposit covering the request wins over a split.
  A sufficient Cashu deposit also beats paying a Lightning fee just for the
  optional buffer. Fee caps must be non-negative whole sats.
- Creation and top-ups share one settlement queue per provider. Cancellation
  after a confirmed deposit preserves partial credit. Recovered mint failures
  trigger fresh sizing without the excluded mint.
- **The canonical key is promoted first.** A bootstrap Cashu credential cannot
  claim a melt, so the provider's `sk-` key is swapped in before the first
  Lightning leg, carrying an unresolved refund marker across the swap.
- Manual `topUp` remains additive and unsplit; the planning fields are only set
  by the automatic paths.

## 0.6.3

### `required` means "prove it"; `exclude` is gone

- **An unreviewed node can serve in `required`.** A valid signed claim now
  enters the candidate set and the live appraisal decides, so no review label,
  manual enable or pin is needed. A negative review, an explicit manual disable,
  a withdrawn listing or a failed proof still refuse the node. `auto` keeps the
  review gate, so nothing starts appraising nodes nobody vetted.
- **`exclude` is removed** from `EnclavaMode`, and `"pinned-excluded"` from
  `EnclavaNotEligibleReason`. Node identity comes from signed listings, so
  "unpinned nodes only" no longer names a set.
- **`pins` is optional** on `createEnclavaTransport`, and a pin carries only
  transport budgets (`origin`, `ttlMs`, `timeoutMs`, `proofTimeoutMs`,
  `failureTtlMs`, `ca`). `isPinned` now answers "does this origin publish an
  enclave claim (or is pinned explicitly)" instead of "was a pin configured".
- **The transport accepts a `ca`** for origins without a per-pin override, so a
  loopback or private enclave does not need a pin entry only to carry a trust
  anchor.

### An Enclava pin is an origin, and usually not even that

A client no longer restates facts that are already inside signed events. This is
a breaking change to `EnclavaTrustSpec`; the daemon side follows in
`routstrd` 0.6.2.

- **`releasePubkey` is gone from a pin.** The release signer is
  `ModelManager`'s Routstr pubkey — the same key reviews come from. Name it once
  on the trust spec (`releasePubkey`) to override, or leave it out.
- **`imageRepository` is gone from a pin.** `verifyEnclavaRelease` parses the
  repository out of the signed record's `image` field and requires that
  reference's digest to equal `image_digest`, so the two cannot disagree inside
  one signature. `resolveEnclavaRelease` no longer takes the value.
- **`coordinate` is gone from a pin.** `enclavaCoordinateOf(event)` derives
  `38421:<author>:<d>` from the listing itself; `verifyEnclavaListingClaim`
  therefore verifies a node's own signature instead of a caller's guess.
- **`pins: []` now means "every discovered origin".** `createEnclavaTransport`
  covers whatever discovery lists, and `assertReady` loads an origin's evidence
  on the first request to it instead of sweeping every origin at startup. A
  narrow allow-list is still available by naming origins in `pins`.
- `ModelManager.readEnclavaIdentity(origin, releasePubkey)` and
  `primeEnclavaIdentity(origin, releasePubkey, force)` no longer take a
  coordinate; `trackEnclavaCoordinate` became `trackEnclavaOrigin`.
- A replaceable listing that withdraws its tags supersedes the earlier version:
  reads collapse each admitted address to its newest version *before* requiring
  the claim, so a retired node is refused instead of falling back to its older
  self.
- `validateEnclavaTrustSpec` refuses `coordinate`, per-pin `releasePubkey`,
  `imageRepository`, `policyPath` and `policySha256` by name. Silently dropping
  one would change what "approved" means.

### A cold origin primes on the release that can authorize, not on any kind-8428

- **A legacy v1 release no longer suppresses priming.** `assertReady` decided
  whether to prime from "the signer has *some* kind-8428". A store holding only a
  `routstr.enclava-image-release.v1` record satisfied that check, the prime that
  would have fetched the current v2 release never ran, and the first request
  failed with "No signed kind-8428 release … matches the attested image digest",
  blaming the image for a stale store. `ModelManager.hasEnclavaReleases` is
  replaced by `hasAuthorizableEnclavaRelease`, which accepts only an unexpired
  v2 record with a valid platform profile.
- **Priming is once per origin per transport.** The first request to an origin
  primes it, concurrent requests share that prime, and a successful
  `transport.prime()` counts as the cold prime for every origin it covered. A
  release published for a newer image is therefore picked up on the first
  request without trusting the store alone.
- **The two release failures are distinguishable.** When no stored record from
  the release signer could authorize any proof, resolution and readiness fail
  with `ENCLAVA_RELEASE_UNAUTHORIZABLE`. When a valid release exists but names a
  different image digest or measurement, the failure stays
  `ENCLAVA_RELEASE_NOT_FOUND`. `EnclavaProviderPrewriteError.code` gains
  `ENCLAVA_RELEASE_UNAUTHORIZABLE`, and `isEnclavaPolicyError` recognizes it.

### `"not-pinned"` becomes `"no-enclave-claim"`

- **The wire reason is renamed.** `EnclavaNotEligibleReason` no longer contains
  `"not-pinned"`; an origin refused under `required` because it publishes no
  enclave claim reports `"no-enclave-claim"`. Provider pins are optional
  narrowing, so "not pinned" named a configuration that no longer exists.
  Consumers switching on the string must update.
- **`isEnclavaPinned()` keeps its name.** It answers "does this transport cover
  the origin" — true for an explicit pin as well as for a published claim — and
  renaming a public client method in a patch release would break callers for no
  semantic gain. The doc comment now says so, and release signer wording
  replaces "pinned signer" in release errors and docs.

### Provider Lightning lifecycle: fund, recover and refund by BOLT11

`LightningPayments` gives an application explicit control over a provider key's
balance. It never pays an invoice, never retries a POST and never logs a
credential: the caller pays the BOLT11 outside the SDK and hands it back. It
needs a node serving the `/v2/lightning` endpoints (`routstr-rs` 0.5.0 or
later); on a node without them the invoice calls fail explicitly with the
node's own status rather than being retried.

- **`createInvoice({ baseUrl, purpose, amountSats, apiKey? })`** posts to
  `v2/lightning/invoice`. `purpose: "create"` opens a key and sends no
  authorization, `"topup"` adds to an existing one and sends the `sk-` key.
  `amountSats` must be an integer between 1 and 1,000,000.
- **`getInvoiceStatus(baseUrl, invoiceId)`** and **`recoverInvoice(baseUrl,
  bolt11)`** read settlement. `recoverInvoice` is the way back from a lost
  response: an unpaid invoice stays recoverable by its BOLT11, so a timeout is
  not a reason to pay again.
- **`acceptPaidInvoice(baseUrl, status, storage)`** stores the `api_key` a paid
  invoice carries, then re-reads the balance through `v1/wallet/info` rather
  than trusting the amount. It refuses to replace a key already stored for that
  provider — a second key is a second balance, and the paid invoice has to stay
  recoverable instead.
- **`refundToLightning(baseUrl, apiKey, lightningAddress)`** posts to
  `v1/wallet/refund` and is the only call that moves sats out. Results carry the
  provider's `refund_id` and status, plus `fee_msats` and `remaining_msats`: the
  provider holds back a fee reserve on the key, and a repeat refund replays the
  same claim instead of paying a second time.
- **A failure keeps the credential.** `LightningPaymentError` carries the HTTP
  status and the provider's structured `detail`, and an ambiguous payout is
  indistinguishable from a successful one — recover by BOLT11 or by the refund
  id rather than deleting the key or re-sending the payment.
- **The refund amount is the gross debited balance**, not necessarily the net
  Lightning proceeds.

## 0.6.2

### A pinned model path reserves against that route's own limits

- The node gates a pinned route with that route's own token limits: core's
  `apply_model_path_pricing` rebuilds an endpoint route from its endpoint's
  `context_length` / `max_completion_tokens`, and a direct route is gated as the
  pinned upstream's own model. `/v1/models/paths` advertises those limits next
  to the route's `sats_pricing`; the SDK only carried the pricing, so
  `nodeGateSats` took the prompt allowance from the catalog entry's
  `top_provider`.
- A route whose limits differ from the catalog's was therefore held too high or
  too low. On one live node the SDK reserved 490 sats against a 10.8-sat gate,
  which a small wallet cannot fund; a route with less prompt room than the
  catalog needed 35.1 sats and the SDK held 7, costing a 402 and a top-up round
  trip on the first try.
- `resolveModelPathSelectors` now returns each route's `limits` beside its
  `satsPricing`, built the way core builds them. The limits travel with the
  pin: ranking candidates, `ModelPathPin`, the resolved request context, every
  failover that swaps the route, and the retry.
- `getRequiredSatsForModel` takes them as a new optional last argument and
  overlays them on the catalog model next to the route's pricing. Nothing
  changes for requests that are not pinned, or for routes that advertise no
  limits.

### An unresolved top-up blocks a provider, not the request

- `ProviderTopUpUnresolvedError` is now a provider-specific failure. The client
  marks the node failed for routing, skips it for the rest of the request, and
  re-sends to a node it can fund. Previously the error aborted the request even
  though only one `baseUrl` had money in doubt, and the node was never demoted,
  so the retry that followed picked it again and walked into the same wall.
- Money is not double-spent by that move. If the first deposit landed it is
  credit on the first node, still refundable and still spendable; failing the
  caller never recovers it. The guard keeps refusing a *second deposit to that
  node* until recovery clears the row.
- The error's `stage` says which case this is: `guard` (refused before minting
  for this attempt: nothing new left the wallet) or `dispatched` (a token may
  have reached the provider). Routing treats both as provider-specific; the
  operator signal does not. `isPreDispatch` exposes the same distinction.
- Explicit caller pins stay on their origin. Otherwise failover follows the
  caller's mode: `required` only tries eligible TEE nodes; `auto` can also
  use an ordinary provider, even if the blocked node was attested.
- When every candidate is blocked, the caller gets the unresolved error rather
  than a generic `FailoverError`, with the node correlation id preserved as
  `nodeRequestId` (`requestId` belongs to the lifecycle).
- The deposit pointer survives the whole request, including its terminal paths.
  A later `guard` hit or a 503 on the retry provider no longer replaces it: the
  most informative unresolved error is kept in the request's shared history
  (dispatched with a correlation id outranks dispatched without one, which
  outranks a guard refusal). The unresolved error takes precedence over a later
  candidate's pre-write refusal at exhaustion.
- Lifecycle: `topup_unresolved` (with `stage`) for the reactive path, and
  `preflight_funding_failed` with reason `provider_topup_unresolved` for the
  preflight path.

### `recoverPendingTopUp` can clear a row the mint proves is spent

- Reclaiming the token is still the only proof that nothing was deposited. When
  the reclaim fails, recovery now asks the mint for the state of **every** proof
  in the token. All spent means the value left the wallet permanently and can
  never be reclaimed, so keeping the guard protects nothing: the row is cleared
  and the provider is unblocked.
- All-spent is not credited. Recovery does not mark the key funded, verify a
  balance, or remove the API key; only the local recovery row changes.
- Anything short of all-spent keeps the guard: none, mixed, `PENDING`, an
  unreachable mint, an undecodable token, or an adapter without the hook. A swap
  error string is never evidence.
- New optional `WalletAdapter.checkTokenProofsSpent(mintUrl, token)` is the only
  accepted source for that answer. It takes the **token**, not decoded proofs,
  because a valid token may carry a short v2 keyset id that only the wallet's
  own keyset list can resolve; decoding it in the SDK would report `unknown` and
  leave a spent deposit guarded forever. The hook must return only secrets the
  mint explicitly reported SPENT and must throw when the answer is incomplete.
  Expected proofs come from the token envelope offline, so a partial answer
  cannot clear a row. Adapters that omit the hook keep today's behaviour: the
  row stays guarded and the next sweep retries.
- `recoverPendingTopUp` reports what happened: `cleared`
  (`reclaimed` | `proof_state_spent` | `cleanup_only`) and, when a check ran and
  did not clear the row, `proofState`
  (`all_spent` | `none_spent` | `mixed` | `unknown`).
- A `settled_cleanup_pending` row still needs only the local cleanup and makes
  no network calls.

### A top-up that never answers retries with another mint

- A provider that accepts the deposit and then says nothing for the full 30 s
  wallet deadline now counts as a mint worth replacing. `_postTopUp` reports
  `timedOut`, and the same-provider retry that already existed for
  untrusted/foreign/rate-limited mints also covers it. A hang carried no
  envelope, so `shouldFailoverToAnotherMint` could never see it and the
  operation gave up on the first attempt.
- Still gated on reclaiming the token. A failed recovery means the first token
  may be in flight, and spending a second one is the double-charge the guard
  exists to prevent; the unresolved error is thrown instead.
- The unanswered mint is remembered for 60 s per provider — the same window and
  mechanism as a `mint_rate_limited` skip — so the next top-up does not walk
  into the same hang. It is recorded when the timeout is observed, before the
  reclaim is attempted, so a failed reclaim does not leave the mint first in
  line for the next attempt (the retry itself stays gated on the reclaim). Keyed
  per provider because the observation is made on that provider's deposit path,
  and the provider URL is normalised so a trailing-slash spelling cannot repeat
  the hang. Expired cooldown entries are pruned on lookup/record and the live
  map is bounded.
- The timed-out mint is a Cashu-only exclusion for the attempt: it can still
  pay the Lightning fallback, and a retry result keeps fields it earned such as
  `lightningPending` or `lightningFailed` when the message is replaced.
- When the retry finds no other eligible mint (the provider accepts only the one
  that timed out), the timeout is kept and reported as temporary mint
  unavailability (`fundingUnavailable: "rate-limited-mint"`) instead of
  collapsing into an insufficient-balance error. A transport that rejects with a
  cross-realm `TimeoutError` or `AbortError` keeps the `timedOut` flag too.
- Why it matters: the provider redeems the token at the mint inside its handler,
  so a mint that is slow for the provider hangs every provider that accepts it.
  Observed in the field: a 30 s hang while the wallet's own swap at that mint
  took 16 ms.


## 0.6.1

### Enclava releases are resolved from the image digest and SNP measurement

- A kind-`38421` listing now carries only
  `["attestation","enclava-tee",origin]`. The legacy four-element tag with a
  release id is refused.
- The transport reads `descriptor_payload.image_digest` and the SNP report's
  launch measurement as untrusted lookup hints. It selects the newest eligible
  release matching **both** from the pinned signer (lowest event id breaks a tie).
  The full verifier independently checks the release-approved digest and measurement.
- Priming paginates the pinned signer's kind-`8428` events. Request-time
  resolution is store-only and fails closed on a miss (`ENCLAVA_RELEASE_NOT_FOUND`,
  surfaced by the transport as `ENCLAVA_POLICY_MISMATCH`).
- `checkEnclavaPinIdentity` is now `checkEnclavaPinListing` (old name kept as a
  deprecated alias): readiness verifies only the stored signed listing and node
  claim, because the applicable release depends on the digest. It returns
  `listingId` instead of `imageDigest`.
- `attestEnclavaProvider` always appraises a supplied `proofBundle` independently:
  no cached verdict, in-flight deduplication, or expiry probe. Standalone callers
  not supplying a bundle retain TTL reuse.
- Restore the transport PASS reuse cache as a latency fast path: the paid socket
  is opened first, then a cache keyed by origin, signed listing id and peer SPKI
  is consulted. A hit skips the proof fetch and appraisal and goes straight to
  the pre-write revalidation. `ttlMs` defaults to 30 s (cap 300 s, `0` disables)
  and `failureTtlMs` backs off rejected/inconclusive verdicts (default 5 s; proof
  and HTTP 429 failures are never cached). Pre-write re-reads the listing and
  re-resolves the authorizing release on both paths, so expiry, withdrawal or
  supersession inside the window still refuses the write.

- A transport failure no longer holds a provider on its own. The first one
  leaves the provider at its normal rank, so the retry that would have used it
  is what earns the second strike; two inside the 210-second failure window put
  the node on the same persisted 25-minute hold as before. A reset still rules
  the node out of the rest of the failing request, so failover never comes back
  to its other routes. Any successful request or newer model discovery clears
  the strike count along with the hold.

## 0.6.0

### Enclava v2 release and node identity

- Replace local and release-embedded policies with `routstr.enclava-image-release.v2`.
  The Routstr team signs per-image platform facts and exact CI provenance once.
  Each node operator publishes a scoped `enclava-node-v1` org/app/keyring tuple
  alongside the release reference in its signed `38421`. The SDK combines these
  inputs with its global hardware, Sigstore and TLS requirements into a v1
  policy for bundled Enclava v0.1.22. Missing or ambiguous inputs fail closed.
  No local policy file or per-node team approval required.

  A v2 `8428` carries image facts plus a `platform` profile, not a finished
  policy: the effective verifier policy is composed from the verified release,
  the node's signed `enclava-node-v1` claim, and SDK constants, so it is not a
  byte-exact copy of a team-authored policy document.
- Enforce optional signed `not_after` at readiness and immediately before write,
  even for cached appraisals. Usage provenance records both `release_id` and
  `listing_id`; `policy_sha256` hashes the effective, lossless verifier input.
- Ship the Enclava JS/WASM verifier with the SDK. `loadEnclavaTrust({ pins })`
  no longer requires separately installed verifier files. Explicit hash-pinned
  verifier overrides remain supported; provider identity, policy, and TLS
  channel-binding requirements are unchanged.

### New: client-configured Enclava attestation

- Configure `RoutstrClient` with `enclava: { mode, transport }`. The Node and Bun
  entrypoints export `createEnclavaTransport`, `validateEnclavaTrustSpec`, and
  `loadEnclavaTrust` for host-pinned verifier artifacts and policies.
- Set `off`, `auto`, `required`, or `exclude` on the client.
  `setEnclavaMode()` changes only new operations; in-flight requests and
  queued funding keep their original mode. Use `isEnclavaPinned()` to check for
  an origin pin. Direct routing and failover honor the same eligibility policy.
- Failover can bootstrap a key on an eligible second provider.

### SDK errors and per-request accounting

- `EnclavaNotEligibleError` and `isEnclavaNotEligibleError` distinguish routing
  eligibility failures from attestation failures. Use the SDK's branded error
  predicates across independently bundled entrypoints, rather than
  `instanceof`. `isEnclavaPrewriteError` matches attestation pre-write errors
  only, not generic `ProviderPrewriteError` failures.
- `routeRequest`, `routeRequests`, and `fetchAIResponse` accept per-request
  `sessionId` for the usage row and an optional `logger` override. Requests
  on the same client can be tracked and logged separately without changing
  client defaults.

### Enclava transport on Node and Bun

- The transport checks runtime capabilities before building a paid request:
  it requires `process.release.name === "node"` (set by Node and Bun),
  `TLSSocket.prototype.getPeerX509Certificate`,
  `TLSSocket.prototype.disableRenegotiation`, and
  `Agent.prototype.createConnection`. Bun 1.4 satisfies these requirements;
  Deno, browsers, and workers are not supported.
- Share a `ModelManager` with normal discovery and prime the signed provider
  identity before routing. In `auto` and `required`, each sensitive call to a
  pinned origin (including wallet info, top-up, and refund) uses the TLS
  connection that passed appraisal. Redirects are not followed.
- A `PASS` is reused briefly (default 30 s) only when the same verifier also
  passes at the end of the window; concurrent same-peer work is shared.
  Proof-endpoint 429s get bounded retry/backoff and are never negatively cached.
  Responses and usage rows can carry locally recorded appraisal hashes.
- A manual provider enable can stand in for a missing review label on a pinned
  origin, but a negative review still blocks admission. Public catalog and
  mint-discovery reads remain unattested.

### Provider review sync

- `syncReviewedProvidersFromNostr` accepts `{ allowNetworkRefresh: false }` to
  evaluate the review policy from the trusted store alone. Without it, a base
  URL that the kind-38421 index does not know triggers a live relay fetch on
  every call, so a local enable/disable paid a relay round-trip (hundreds of
  milliseconds, up to the 5 s query timeout) to reach the same verdict. An
  unresolved URL still fails closed: it is unreviewed, never enabled. The
  default is unchanged, because the refresh is what recovers a node whose
  announcement is missing from the persistent cache.

### Provider reachability

- Automatic routing and failover prefer recent model catalogs, then price.
  A transport failure immediately puts a provider on a persisted 25-minute
  hold. Routing still tries a held node if nothing else is usable for the
  model. A newer successful model discovery or inference lifts the hold
  without clearing unrelated model or path cooldowns.
- Debug logs report catalog reachability before each inference attempt,
  including failover attempts.

### Model-path cache

- Clearing the model-path cache now prevents older pending requests from
  repopulating it. Failed per-model lookups no longer return routes that
  reached the one-hour stale limit.

### Local model-path policy

- A local kind-38427 whitelist overrides the advertiser per model, including
  aliases, rather than replacing the entire advertised whitelist. Clearing
  the local policy restores the advertiser's policy, or leaves no whitelist.
- A local entry may be `{"unpinned": true}` to turn the advertiser's curation
  off for one model and route it on price order instead. Omitting a model keeps
  the advertiser's policy, so the opt-out needs its own spelling. A mapping
  change that makes two stored spellings name one model keeps routing and
  `getModelPathPolicySource` in agreement: the opt-out wins.
- `setModelPathWhitelistFromIdentity` accepts `{ merge, remove }`, so editing
  one model cannot drop another model's policy or opt-out, and
  `getModelPathPolicySource` reports which tier supplied a model. `remove`
  without `merge: true` is rejected: the entries a removal preserves are the
  ones only a merge keeps, so without one the call replaced the whole document
  and an operator dropping a single model lost every entry while being told the
  edit was applied.
- Both bundled discovery adapters persist the two signed documents separately
  so the same policy and its source survive an offline restart.
- A local policy edit with a timestamp that cannot supersede the existing local
  document errors with a retry time instead of silently keeping the old policy.
  A same-second edit is signed one second later instead of failing, because a
  CLI that writes twice in a row has no actionable way to wait. The advance
  never leaves the accepted future-dated window: at that edge the call fails
  before signing, with the second to retry at.

### Unresolved top-ups block further deposits in every mode

- If a provider may have received a top-up and the wallet cannot reclaim its
  proofs, `ProviderTopUpUnresolvedError` blocks another deposit to that provider,
  pinned or not. The built-in store retains this guard across restarts. Retry mint
  recovery with `client.getCashuSpender().refundXcashuTokens(mintUrl)`. If the
  provider credited the deposit, independently confirm settlement of that exact
  token before calling `client.getBalanceManager().reconcileSettledTopUp(baseUrl, token)`.

### Unresolved refunds quarantine their API key

- A refund that fails without a definitive answer (the 30 s timeout, a lost
  response, a network error, a 5xx, or an in-flight/stuck claim) now marks its
  API key as refund-pending. The node dispatches the payout before it answers,
  and it re-serves that token on a later refund request only while the key's
  balance is zero. Topping the key up made the next refund claim the new
  deposit instead, stranding the earlier payout until the node's sweep.
- While the marker is set, `topUp`/`ensureBalance` refuse to fund the key
  (`TopUpResult.refundPending`), a dead bootstrap key is not replaced with a
  fresh deposit, and the key is not removed. Unpinned requests skip a provider
  whose bootstrap key is both invalid and refund-pending. To retry the refund, call
  `CashuSpender.refundProviders(mintUrl)` on the configured client; the SDK does
  not schedule API-key sweeps. The quarantine lifts when the payout token is
  durably ours, the node confirms a paid Lightning refund, or it reports no
  recoverable payout (no balance, balance too small, in-flight requests, or a
  swept refund).
- The marker is persisted on the key record (`refundPendingAt`) and survives a
  restart and the bootstrap-token → canonical-key promotion, which the node
  resolves to the same key row. Managers that share a custom storage adapter
  without the optional persistence methods share the guard in memory.
- A refund failure that leaves an unresolved claim no longer aborts the request
  with `ProviderError`; it fails over, since the key is preserved and a later sweep
  can reclaim the payout.

### Breaking: removed the per-request `X-Cashu` payment mode

- `RoutstrClient` no longer spends a fresh Cashu token per request or sends the
  `X-Cashu` header. Requests always settle with the provider's API key.
- Removed the xcashu error-recovery path: reading `x-cashu` refund headers,
  receiving refund proofs before failing over, and the xcashu-only
  `token_already_spent` / credential-purge branches. Bootstrap-token recovery
  (a stored `cashu…` credential) still runs in API-key mode.
- `mode` is now a deprecated single-value argument (`"apikeys"`); `getMode()`
  always returns `"apikeys"`. Passing `"xcashu"` is a type error.
- The `xcashuTokens` store and `refundXcashuTokens` sweep remain: API-key mode
  still uses them as its outgoing-token ledger for bootstrap deposits and
  top-ups, and they recover IOUs left by older xcashu-mode clients.
- `scripts/routstr-daemon.ts` no longer accepts `--mode`; the daemon always
  runs in API-key mode.

## 0.5.2

### Provider session headers

- `routeRequest`/`routeRequests` now forward the caller's session and request
  correlation headers (`x-session-id`, `session-id`, `session_id`,
  `x-session-affinity`, `x-opencode-session`, `x-client-request-id`) to the
  selected provider, alongside the existing `anthropic-beta` pass-through.
  Names are matched case-insensitively and the values are kept on same-provider
  retries and provider failover, so prompt-cache affinity survives a re-send.
- Still not forwarded: `Authorization`, `x-api-key`, `X-Cashu`, cookies, and any
  header outside that allowlist. The SDK keeps attaching the selected provider's
  own payment credential. These identifiers are visible to the provider — send
  only what you intend it to see.
- A hint whose value cannot be sent as an HTTP header (non-Latin-1 characters,
  CR/LF/NUL, or empty) is dropped with a warning instead of failing the request.
  A CJK or emoji session id previously reached `fetch` and threw a `TypeError`
  that escaped failover.

### Caller system messages (PR #151)

- `fetchAIResponse` now sends the caller's `system` messages instead of
  dropping them, wherever they sit in `messageHistory`. The SDK's own notes
  from `onMessageAppend` ("Generation stopped.", "Uncaught Error: ...") are
  `system` messages too, so leave them out of the history you pass back.

### Anthropic usage tracking (PR #153)

- Fix `/v1/messages` usage tracking for raw Anthropic and Routstr-normalized
  responses. Count cache reads and writes once and keep streamed token totals
  consistent across usage deltas and terminal cost events. Billing is unchanged.

### Inference deadlines

- Bound the inference request itself, which previously had no local deadline:
  `fetch` was called with only the caller's abort signal, so a provider that
  accepted the connection and then stopped talking held the request until the
  runtime's own ~300 s network timeout. Nothing fired earlier, so the provider
  was never cooled down and no failover was attempted.
- Two budgets, because they cover different failures:
  - **Time to first byte** (`deadlines.ttfbMs`, default 180 s) bounds the wait
    for response headers. The default is measured: on production traffic the
    p99 is 33.5 s, but reasoning models legitimately emit nothing for up to
    ~260 s while thinking, so a shorter default would abort real answers.
  - **Inter-chunk idle** (`deadlines.idleMs`, default 180 s) bounds silence in a
    started stream, re-armed whenever a read begins. It is deliberately as
    generous as the headers budget: a provider may return `200` and then stay
    silent while a reasoning model thinks, and there is no failover left at that
    point, so the cost of too small a value is a truncated answer. A healthy stream that keeps
    emitting is never cut off, however long it runs, and a consumer that pauses
    (backpressure) is not mistaken for a stall.
- A response body that is not a stream gets `deadlines.bodyMs` (disabled by
  default) instead of the inter-chunk budget, since silence until the complete
  body is expected.
- Expiry before headers is reported as `InferenceTimeoutError`
  (`name: "TimeoutError"`, with the phase in the message) and takes the existing
  network-error path: the provider is cooled down and the request fails over.
- Expiry after headers cannot fail over — bytes already reached the caller and
  re-sending would duplicate the answer — so the stall is surfaced to the
  consumer and the same cooldown scope is recorded for the next request.
- Deadlines never change what a caller sees: a caller abort stays an
  `AbortError` and is never recorded as a provider fault. This includes a
  caller's own `AbortSignal.timeout`, whose rejection is also named
  `TimeoutError`: classification uses the local deadline flag, not the error
  name, so a caller's timeout never cools a healthy provider down.
- A stall after headers is scoped to the model (or pinned model path) instead of
  the whole provider: the node answered, so its other models stay usable. It is
  recorded as one failure, so `ProviderManager`'s existing two-strike policy
  still decides when a cooldown begins; this change records the fault and does
  not re-tune cooldown behaviour.
- The attempt's deadline is disposed before an error response is handed to
  failover, so an opt-in `bodyMs` budget cannot fire during the failover chain
  and be misread as a new provider stall.

### Local identity precedence for discovery policy

- Add `identityPubkey` / `identitySigner` to `ModelManagerConfig`. When an
  identity is configured, signed events authored by it outrank the configured
  discovery author for `38427` (model-path whitelist). Precedence outranks
  newness, so an advertiser publishing later does not silently undo an explicit
  local choice; within each tier the existing newest-wins rule still applies.
  Unset by default, and with no identity the filters, cache keys and behaviour
  are unchanged.
- Add `setModelPathWhitelistFromIdentity`, `publishModelPathWhitelist`,
  `getLocalModelPathWhitelist` and `getIdentityPubkey`. Writing is local only;
  broadcasting is a separate explicit call. `setModelPathWhitelistFromIdentity({})`
  clears the local document and falls back to the configured author.
- Only the store read is widened. Relay queries stay author-scoped, so a local
  preference neither depends on relay availability nor gets published by setting
  it. An unknown author is still rejected, and stored events must verify.
- Kinds `38423` (curated models) and `38426` (model-id mappings) are **not**
  identity-widened: `identitySigner` only signs 38427, so no local document of
  those kinds can be written through the public API. The advertised version
  remains authoritative for both.
- Fix `compareConfigVersions` to use the same `created_at`-then-`id` ordering as
  the rest of discovery, so the version a reader selects is the version
  `publishModelPathWhitelist` broadcasts on a same-second tie.

## 0.5.1

### Exhausted upstream errors (PR #141 and follow-up)

- Classify exhausted chains from **all attempts**, including same-provider
  retries: validation-only 400/422 returns 400 if present, otherwise 422;
  uniform 5xx/424/429 preserves that status; mixed chains return 502. Existing
  image-capability 404 handling is unchanged.
- **Breaking change introduced by #141:** ordinary exhausted upstream errors now
  return an SDK JSON envelope (`error.type: "all_providers_failed"` and
  `error.errors[]`) rather than a verbatim final response or, for provider-account
  401/402/403, a thrown `FailoverError`. Code catching `FailoverError` for those
  provider-account failures must also inspect the returned response status and
  body. This includes untyped/provider-account 402 responses. Genuine local
  wallet failures retain their typed errors and recovery behavior.
- Fix node-local key failures incorrectly treated as provider-account failures:
  known node authentication codes and explicit error scope preserve the existing
  local `FailoverError`/financial-error semantics.
- Preserve diagnostic text for short chat replies and large requests, preserve
  documentation links and machine-readable `type`/`code`, and redact only
  credentials in messages using a separately tested pure helper.
- Preserve the earliest valid `retry-after` deadline when every attempt returned
  429. Other aggregate headers remain reconstructed rather than copied wholesale
  from the final node.

See [upstream error aggregation](UPSTREAM_ERROR_AGGREGATION.md) for the contract.

### Structured 402 payment requirements (PR #142)

- Parse canonical HTTP 402 envelopes from routstr-core: millisatoshi amounts
  (`requiredMsats`, `availableMsats`, `shortfallMsats`, `reservedMsats`), the
  `minimum_balance_required` code, `model`/`unit`, and the pricing audit trail.
  Legacy envelopes keep working.
- Add the `isPaymentRequiredError` type guard for a fully structured local
  shortfall, distinct from an upstream-provider 402.

### Request funding

- Gate request funding on cancellation before any financial work, so an already
  aborted caller never starts a top-up.
- Share an in-flight top-up between cancelled and live callers instead of
  abandoning it: cancelled callers are dropped from the batch, the top-up is
  re-sized for the remaining callers, and settlement still happens once.
- Coordinate automatic funding from fresh shared balances (PR #138) so
  concurrent requests do not each fund the same shortfall.
- Wait for a key's in-flight requests before failing a 402, and bound the
  reserved-balance wait with a revalidation of the available balance.
- Stop force-refunding once a mint can pay the top-up, and keep an unspent
  deposit token when its refund finds no key.
- Attribute stream cost independently of shared wallet balances, and deliver
  stream EOF before accounting settlement so a settled stream is not delayed by
  cost attribution.

### Client and discovery

- Fail over on a reset socket and retry the same provider once; socket retries
  are restricted to safe HTTP methods (PR #132).
- Preserve exhausted validation errors without masking upstream failures, and
  redact bounded original spans without rewriting existing markers.
- Preserve slash-qualified model-path route identifiers and budget model-path
  fields before serialization.
- Guard post-response credential promotion by token ownership (PR #144).
- Interpret legacy `retry-after` dates as GMT.
- Add opt-in local-network provider URL filtering via
  `ModelManagerConfig.filterLocalNetworkUrls` (off by default), with
  `includeProviderUrls` still taking precedence.
