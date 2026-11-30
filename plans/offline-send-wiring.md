# Offline (no-swap) Cashu sends in the SDK

routstrd now has a `offline` send method: it hands over whole proofs the wallet
already holds, without asking the mint to swap, and reports the token's real
face value (`actualAmount`), the overpayment, and `mode: "offline" | "online"`
when an overpay cap forced a normal swap instead
(`src/daemon/wallet/offline-send.ts`, `src/daemon/wallet/coco-client.ts`).

The SDK spends Cashu in two places, and both currently always swap:

1. `CashuSpender.spend()` — creates a token for a caller, or an initial API key
   for a provider (`client/RoutstrClient.ts` `_spendToken`).
2. `BalanceManager.createProviderToken()` — creates the token a provider
   top-up deposits (`_topUpImpl`, `refundXcashuTokens`).

This plan wires the no-swap send through the SDK's wallet abstraction so both
paths can use it when the wallet supports it, while keeping the SDK's existing
exactness, recovery and accounting guarantees.

## Why it is worth it

- **No mint round-trip.** A no-swap send is local: one less (often two fewer)
  request(s) per spend, which matters for provider top-ups in a hot path.
- **Works when the mint is unreachable or IP-blocked.** Today a blocked mint
  fails the send and the SDK fails over to another mint (`isNetworkErrorMessage`
  in `createProviderToken`) or throws "Your mint … is unreachable or is blocking
  your IP". A no-swap send still succeeds, because nothing leaves the process.
- **No swap fee**, and no keyset counter burn.

The cost is overpayment: whole proofs mean the token can be worth more than the
requested amount. For provider deposits that extra value is credited to the
caller's provider balance (recoverable via the existing refund path), so a
bounded overpay is a trade, not a loss. For a token handed to a third party it
is real money, which is why the cap must be explicit there.

## Design

### Capability, not a flag on the adapter

`WalletAdapter` grows a small optional surface. Everything is optional, so every
existing adapter (routstrd, routstr-chat, the scripts, user adapters) keeps
compiling and behaving exactly as today.

```ts
// wallet/interfaces.ts
export interface OfflineSendOptions {
  /** Max token face value as a multiple of `amount` (>= 1). Default 1. */
  overpayCap?: number;
  /** Called with the token before it is handed over; throwing means the
   *  adapter must roll the send back (or leave it for its own sweep). */
  persistToken?: (token: string) => Promise<void>;
  /** Checked before any financial work starts. */
  signal?: AbortSignal;
  /** P2PK locking needs mint-issued proofs, so it cannot be honoured
   *  without a swap. Adapters must reject rather than ignore it. */
  p2pkPubkey?: string;
}

export interface OfflineSendOutcome {
  token: string;
  mintUrl: string;
  /** Face value of `token`; >= the requested amount. */
  amount: number;
  /** `offline` = no swap happened; `online` = the cap forced a swap. */
  mode: "offline" | "online";
  /** Only set when `mode === "offline"`; the handle for finalize/reclaim. */
  operationId?: string;
}

export interface WalletAdapter {
  // …existing members…

  /** True when sendTokenOffline can work for this wallet right now. */
  supportsOfflineSend?(): boolean;
  sendTokenOffline?(
    mintUrl: string,
    amount: number,
    options?: OfflineSendOptions,
  ): Promise<OfflineSendOutcome>;
  /** The token was accepted: assert it locally, no mint call. */
  finalizeOfflineSend?(operationId: string): Promise<void>;
  /** The token was not accepted: swap its proofs back into the wallet.
   *  Resolves `already-spent` when the mint says they left the wallet. */
  reclaimOfflineSend?(
    operationId: string,
  ): Promise<"reclaimed" | "already-spent">;
}
```

### Who owns the overpay decision

**The adapter**, because only the wallet knows the proofs. The SDK passes
`overpayCap`; the adapter must either honour it (no-swap send) or fall back to
an online swap and say so with `mode: "online"`. This mirrors routstrd, where
`sendCashuOffline` already previews the selection and falls back before creating
an operation, then re-checks in `prepare`.

The SDK still validates the result as a defence against adapter bugs: decode the
token with `getTokenMetadata` (already imported in `CashuSpender`) and reject a
`mode: "offline"` token whose face value exceeds `floor(amount * overpayCap)`.

Rejected alternative: the SDK does the proof selection itself
(`cashu-ts`'s `wallet.sendOffline` exists and routstr-chat already uses it for
melts). That would drag proof reservation, crash recovery, NIP-60/nutzap
bookkeeping, P2PK input signing and per-wallet locking into the SDK, which is
framework-agnostic by design. The adapter is the only layer that can promise
"these proofs are mine until this token is settled".

### Policy: what the SDK asks for, and when

The rule that shipped (`wallet/offlineSend.ts`):

> Use the 3x cap while `3 x amount` is **strictly below half** of the largest
> single-mint balance. At or above that line, swap for the exact amount.

```ts
export function offlineSendPolicyFor(amount, maxMintBalance): OfflineSendPolicy {
  if (!(amount > 0) || !(maxMintBalance > 0)) return ONLINE_ONLY;
  return amount * 3 < maxMintBalance * 0.5
    ? { enabled: true, overpayCap: 3 }
    : ONLINE_ONLY;
}
```

`ONLINE_ONLY` means the spend takes the existing swap path for the amount the
caller already computed — for a bootstrap deposit that is the 1.4x top-up
amount, unchanged.

Why half the largest balance: the overpay only happens when the wallet cannot
make the amount from whole proofs, and the worst case is three times the
request. Judging that against the largest mint balance keeps a single small
spend from risking a large share of the wallet, while a well-funded wallet
still gets the no-swap fast path for its routine deposits.

Guards on top of the policy: `p2pkPubkey` (needs mint-issued proofs) and `msat`
mints always swap. The policy is computed in `BalanceManager._createProviderToken`
from its own balance read, so every spend — `CashuSpender.spend`, `topUp`,
`ensureBalance` — gets the same rule. `CreateProviderTokenOptions.offline`
overrides it for callers that need to force either mode.

### Settlement, and the one rule that must not be broken

An offline operation's proofs are reserved locally and are *not* spent until
someone says so. The SDK already has exactly one owner for "token handed to a
provider, outcome unknown": the xcashu record. Extend it instead of inventing a
second ledger:

```ts
export interface XCashuTokenEntry {
  // …existing…
  /** Set for tokens created by a no-swap send. */
  offline?: { operationId: string; mintUrl: string };
}
```

Then, in `_topUpImpl` and `refundXcashuTokens`:

- **Provider accepted the token** → `finalizeOfflineSend(operationId)`
  (fire-and-forget with error logging; a failure just leaves the operation for
  the wallet's own sweep, and must never fail the top-up).
- **Provider refused / top-up failed** → `reclaimOfflineSend(operationId)`
  instead of `receiveToken(token)`. Receiving our own offline token requires a
  swap anyway; reclaim *is* that swap, performed by the wallet that owns the
  operation.
- **`reclaimOfflineSend` answers `already-spent`** → the provider took the
  proofs after all: finalize and follow the existing `TOKEN_ALREADY_SPENT`
  handling (`recover`/provider-balance path), never receive it again.

Rule: for an offline token the SDK must call **either** `reclaimOfflineSend`
**or** `receiveToken`, never both. That is the double-credit guard, and it needs
a test.

Second rule: an offline token is only ever handed over after `persistToken`
resolved. That preserves today's `sendToken` contract ("the wallet keeps its own
copy when this rejects") and means a crash between reservation and persistence
cannot lose the token string — the wallet's operation record still holds it, so
its sweep can reclaim or mark it spent.

### Accounting

- `ProviderTokenResult.amountSpent` and `SpendResult.balance` become the token's
  **face value** (decoded from the returned token), not the requested amount.
  `requestedAmount` is added so callers can still see the difference.
- `SpendResult` and `TopUpResult` gain `mode?: "offline" | "online"` and
  `operationId?: string`.
- No change needed for balances: routstrd reports `snapshot.spendable`
  (`coco-client.ts` `getBalances`), which already excludes inflight proofs, and
  a pending offline token is excluded from both sides until it settles.

## Changes, file by file

### routstr-sdk

1. `wallet/interfaces.ts` — `OfflineSendOptions`, `OfflineSendOutcome`, four
   optional `WalletAdapter` members, `XCashuTokenEntry.offline`.
2. `wallet/offlineSend.ts` (new) — policies, `tryOfflineSend`, cap validation,
   unit/p2pk/maxAmount guards.
3. `wallet/BalanceManager.ts` — `CreateProviderTokenOptions.offline?`;
   try offline before `walletAdapter.sendToken` in `_createProviderToken`
   (inside the existing candidate-mint loop, so a blocked mint now succeeds
   instead of falling through); return `mode`/`operationId`/`requestedAmount`;
   finalize/reclaim in `_topUpImpl`; offline branch in `_recoverFailedTopUp`
   and `refundXcashuTokens`; carry `offline` through the xcashu record.
4. `wallet/CashuSpender.ts` — `SpendOptions.offline?`; pass the policy to
   `createProviderToken`; use the offline path directly when there is no
   `BalanceManager`; `balance` = actual, `mode`/`operationId` on the result.
5. `client/RoutstrClient.ts` — optional client config
   (`offlineSend?: Partial<OfflineSendPolicy>`) threaded into both paths; store
   the offline metadata with the xcashu record in `_spendToken`; use the actual
   amount in logs/`tokenBalance` seeds.
6. `wallet/index.ts` — export the new module (already `export *`).
7. `README.md` + `CHANGELOG.md` — document the adapter members and the policy.

### routstrd (the first real adapter)

1. `src/daemon/wallet/index.ts` — `supportsOfflineSend`,
   `sendTokenOffline` → `client.sendCashuOffline(amount, mintUrl, { overpayCap })`
   (reuse the existing `"Proof already reserved by operation"` retry loop),
   `finalizeOfflineSend` → `client.markSendSpent`, `reclaimOfflineSend` → new
   client method.
2. `src/daemon/wallet/wallet-client.ts` + `coco-client.ts` — add
   `reclaimOfflineSend(operationId)`: `coco.ops.send.reclaim` for a pending
   offline operation (its rollback delegates to the default handler, i.e. the
   online swap), mapping "not pending"/"already finalized" to
   `already-spent`/no-op. `previewOfflineSend` does not need to be exposed: the
   cap is enforced where the proofs are.
3. `package.json` — pin the new `@routstr/sdk` once released.

### routstr-chat (follow-up)

`features/payments/request.ts` `sdkWallet` → `purse.sendOffline(...)` backed by
`WalletExecutor` using `wallet.sendOffline(amount, proofs, { exactMatch: false,
includeFees: true })`, with the journal record as the operation handle
(`finalize`/`reclaim` map to the existing journal kinds). Its purse already has
`sendOffline`-style selection for melts (`features/book/executor.ts`
`payPick`), so most of the machinery exists.

## Phases

1. **Done** — contract, `offlineSend.ts`, the 3x/50% policy, `BalanceManager`
   and `CashuSpender` wiring, storage metadata, tests (`tests/unit/offlineSend.test.ts`).
2. **Next** — routstrd's adapter: `sendTokenOffline` → `client.sendCashuOffline`,
   `finalizeOfflineSend` → `client.markSendSpent`, `reclaimOfflineSend` → a new
   `client.reclaimOfflineSend` (coco `ops.send.reclaim`; offline rollback already
   swaps the proofs back). Needs an SDK release first, since routstrd pins npm.
3. **Later** — routstr-chat's adapter (`purse.sendOffline` over
   `WalletExecutor`, which already uses cashu-ts `sendOffline` for melts), then
   a caller-facing `spend({ offline })` option.

## Tests

Fake-adapter unit tests (`tests/unit/offlineSend*.test.ts`):

- policy disabled / unsupported adapter / `p2pkPubkey` / `msat` → normal
  `sendToken` is called, exactly once.
- `mode: "offline"` result → token used, `balance` = face value, `operationId`
  recorded on the xcashu entry.
- adapter returns an offline token above the cap → SDK refuses it (adapter-bug
  guard) and does not persist or deposit it.
- `persistToken` rejects → `reclaimOfflineSend` called; the xcashu record is not
  left behind; a throwing reclaim surfaces the operation id.
- top-up success → `finalizeOfflineSend` called once; failure of finalize does
  not fail the top-up.
- top-up failure → `reclaimOfflineSend`, and `receiveToken` is **never** called
  for that token.
- `reclaimOfflineSend` → `already-spent` → finalize + existing
  already-spent branch, no double credit.
- rate-limited/blocked mint: offline succeeds where `sendToken` would throw
  `isNetworkErrorMessage`.
- concurrent sends on the same adapter still serialize (`walletSendQueues`).

routstrd side: adapter unit tests for the four members against a fake
`WalletClient`, plus one integration-style test that an offline deposit
finalizes and a refused one reclaims.

## Risks

- **Double credit** if both reclaim and receive run. Mitigated by the single
  rule above plus a test.
- **Stuck proofs** when reclaim needs the mint and the mint is down. Same
  exposure routstrd already has; the xcashu record and the wallet's sweep both
  remain, and both operations are idempotent.
- **Two sweeps, one operation.** The SDK reclaims on failure; routstrd's
  `wallet sweep-offline` is manual and age-gated. Reclaim of an already
  finalized operation must be a no-op in the adapter, not an error.
- **Accounting drift** if any caller keeps assuming `balance === amount`. Audit
  the `spendResult.balance` / `amountSpent` readers during phase 2.
- **Cap creep.** A 3x cap on a 1000-sat deposit is 3000 sats at a provider that
  may vanish. `maxAmount` exists to bound this; pick it deliberately.

## Open questions

1. Default for deposits: `OFFLINE_EXACT` (no overpay, still saves swaps) or
   `OFFLINE_RESILIENT` (cap 3, survives a blocked mint)? I lean exact by
   default and resilient by config.
2. Is a per-call opt-in enough, or does the operator want a daemon-level config
   (`ROUTSTRD_OFFLINE_SEND=resilient`) in routstrd too?
3. Should `reclaimOfflineSend` live on `WalletAdapter` at all, or should the SDK
   keep parking offline tokens in the xcashu record and let the wallet's own
   sweep settle them? The former is prompt; the latter is less code but leaves
   funds inflight for a while.
4. Do we want `previewOfflineSend` on the adapter so the SDK can log/refuse
   before any reservation? Not needed for v1; add only if a caller needs to show
   the expected overpay.
5. `includeFees`: the online path hands over `amount` face value and the
   provider pays its receive fee; cashu-ts' offline selection can include the
   receiver fee so the provider nets exactly `amount`. Pick one and document it
   — I would keep `includeFees: true` in adapters so both modes credit the same.
