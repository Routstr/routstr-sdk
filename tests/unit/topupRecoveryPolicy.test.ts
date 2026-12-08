/**
 * Recovery policy for a top-up row whose deposit outcome is unknown.
 *
 * Reclaiming the token is the only proof that nothing was deposited. When the
 * mint refuses the reclaim, the token may simply be spent — the node took it.
 * A spent token can never be reclaimed again, so keeping the guard protects
 * nothing and blocks the provider forever.
 *
 * The only acceptable evidence for that judgement is the mint's own NUT-07
 * answer for **every** proof in the token. Nothing here may infer settlement
 * from a swap error string, a missing answer, or the provider's balance.
 */
import { getDecodedToken, getEncodedToken } from "@cashu/cashu-ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BalanceManager,
  ProviderTopUpUnresolvedError,
} from "../../wallet/BalanceManager";
import type { WalletAdapter } from "../../wallet/interfaces";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import {
  createMemoryDriver,
  createSdkStore,
  createStorageAdapterFromStore,
} from "../../storage";

const PROVIDER = "https://provider.example.com/";
const MINT = "https://mint.example.com";
const KEYSET = "00cadd580ab9ab9a";
const SECRETS = ["secret-one", "secret-two"];

const encodedToken = (secrets: string[] = SECRETS) =>
  getEncodedToken({
    mint: MINT,
    unit: "sat",
    proofs: secrets.map((secret, index) => ({
      id: KEYSET,
      amount: 4 + index,
      secret,
      C: `02${"22".repeat(32)}`,
    })),
  } as never);

const discovery = {
  getCachedMints: () => ({ [PROVIDER]: [MINT] }),
} as unknown as DiscoveryAdapter;

type CheckTokenProofsSpent = NonNullable<WalletAdapter["checkTokenProofsSpent"]>;

interface Options {
  token?: string;
  checkTokenProofsSpent?: CheckTokenProofsSpent;
  receiveToken?: WalletAdapter["receiveToken"];
}

/** Leave a real `pending` row behind through the normal failure path. */
async function pendingRow(options: Options = {}) {
  const token = options.token ?? encodedToken();
  const driver = createMemoryDriver();
  const { store, hydrate } = createSdkStore({ driver });
  await hydrate;
  const storage = createStorageAdapterFromStore(store);
  const receiveToken =
    options.receiveToken ??
    (async () => ({
      success: false,
      amount: 0,
      unit: "sat" as const,
      message: "Token already spent",
    }));
  const wallet = {
    receiveToken,
    ...(options.checkTokenProofsSpent
      ? { checkTokenProofsSpent: options.checkTokenProofsSpent }
      : {}),
  } as unknown as WalletAdapter;
  const manager = new BalanceManager(wallet, storage, discovery);
  vi.spyOn(manager, "createProviderToken").mockResolvedValue({
    success: true,
    token,
    selectedMintUrl: MINT,
  });
  // The deposit response is lost: the token left the wallet, the outcome is
  // unknown, and the row is written as `pending` before the POST.
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("network unavailable");
  }));
  await expect(
    manager.topUp({ mintUrl: MINT, baseUrl: PROVIDER, amount: 10, token: "api-key" })
  ).rejects.toBeInstanceOf(ProviderTopUpUnresolvedError);
  expect(storage.getXcashuTokensForBaseUrl(PROVIDER)).toHaveLength(1);
  expect(() => manager.assertNoUnresolvedTopUp(PROVIDER)).toThrow(
    ProviderTopUpUnresolvedError
  );

  const reload = async () => {
    const reopened = createSdkStore({ driver });
    await reopened.hydrate;
    return createStorageAdapterFromStore(reopened.store);
  };

  return { manager, storage, wallet, token, reload };
}

describe("recoverPendingTopUp: mint proof state decides", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("clears the row and unblocks when the mint confirms every proof is spent", async () => {
    const checkTokenProofsSpent = vi.fn<CheckTokenProofsSpent>(
      async () => new Set(SECRETS)
    );
    const t = await pendingRow({ checkTokenProofsSpent });

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({
      success: true,
      cleared: "proof_state_spent",
      proofState: "all_spent",
    });
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toEqual([]);
    expect(() => t.manager.assertNoUnresolvedTopUp(PROVIDER)).not.toThrow();
    // All-spent is not credited: the key is left exactly as it was.
    expect(t.storage.getApiKey(PROVIDER)).toBeNull();
    // Durable, not just in memory.
    expect((await t.reload()).getXcashuTokensForBaseUrl(PROVIDER)).toEqual([]);
    expect(checkTokenProofsSpent).toHaveBeenCalledWith(MINT, t.token);
  });

  it("clears a token whose short v2 keyset id only the wallet can resolve", async () => {
    // Version byte 0x01 marks a short keyset id: cashu-ts refuses to decode it
    // without the mint's keyset list, so an SDK-side decode must not run. The
    // offline metadata still names every proof, which is what the policy needs.
    const shortV2 = getEncodedToken({
      mint: MINT,
      unit: "sat",
      proofs: SECRETS.map((secret, index) => ({
        id: "01abcdef",
        amount: 4 + index,
        secret,
        C: `02${"22".repeat(32)}`,
      })),
    } as never);
    const checkTokenProofsSpent = vi.fn<CheckTokenProofsSpent>(
      async () => new Set(SECRETS)
    );
    const t = await pendingRow({ token: shortV2, checkTokenProofsSpent });

    expect(() => getDecodedToken(shortV2, [])).toThrow(/short keyset ID v2/i);

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({
      success: true,
      cleared: "proof_state_spent",
      proofState: "all_spent",
    });
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toEqual([]);
    expect(() => t.manager.assertNoUnresolvedTopUp(PROVIDER)).not.toThrow();
  });

  it("keeps the guard when the adapter's answer omits a proof", async () => {
    // A partial answer must never clear: expected proofs come from the token,
    // not from whatever the adapter happened to report.
    const t = await pendingRow({
      checkTokenProofsSpent: async () => new Set([SECRETS[0]]),
    });

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({ success: false, proofState: "mixed" });
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toHaveLength(1);
  });

  it("keeps the guard when the mint says no proof is spent", async () => {
    const checkTokenProofsSpent = vi.fn<CheckTokenProofsSpent>(async () => new Set<string>());
    const t = await pendingRow({ checkTokenProofsSpent });

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({ success: false, proofState: "none_spent" });
    expect(result.cleared).toBeUndefined();
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toHaveLength(1);
    expect(() => t.manager.assertNoUnresolvedTopUp(PROVIDER)).toThrow(
      ProviderTopUpUnresolvedError
    );
    expect((await t.reload()).getXcashuTokensForBaseUrl(PROVIDER)).toHaveLength(1);
  });

  it("keeps the guard on a mixed answer, even though one proof is spent", async () => {
    const t = await pendingRow({
      checkTokenProofsSpent: async () => new Set([SECRETS[0]]),
    });

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({ success: false, proofState: "mixed" });
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toHaveLength(1);
    expect(() => t.manager.assertNoUnresolvedTopUp(PROVIDER)).toThrow(
      ProviderTopUpUnresolvedError
    );
  });

  it("keeps the guard when the proof-state check fails", async () => {
    const t = await pendingRow({
      checkTokenProofsSpent: async () => {
        throw new Error("mint unreachable");
      },
    });

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({ success: false, proofState: "unknown" });
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toHaveLength(1);
    expect(() => t.manager.assertNoUnresolvedTopUp(PROVIDER)).toThrow(
      ProviderTopUpUnresolvedError
    );
  });

  it("keeps the guard when the adapter offers no proof-state hook", async () => {
    const t = await pendingRow();

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({ success: false, proofState: "unknown" });
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toHaveLength(1);
  });

  it("keeps the guard when the stored token cannot be decoded", async () => {
    const checkTokenProofsSpent = vi.fn<CheckTokenProofsSpent>(
      async () => new Set(SECRETS)
    );
    const t = await pendingRow({
      token: "cashu-not-a-real-token",
      checkTokenProofsSpent,
    });

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({ success: false, proofState: "unknown" });
    // Nothing was asked, because there was nothing trustworthy to ask about.
    expect(checkTokenProofsSpent).not.toHaveBeenCalled();
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toHaveLength(1);
  });

  it("finishes a settled row's cleanup without touching the network", async () => {
    const checkTokenProofsSpent = vi.fn<CheckTokenProofsSpent>(
      async () => new Set(SECRETS)
    );
    const t = await pendingRow({ checkTokenProofsSpent });
    const receiveToken = vi.spyOn(t.wallet, "receiveToken");
    receiveToken.mockClear();
    (t.manager as unknown as {
      _setTopUpState: (baseUrl: string, token: string, state: string) => void;
    })._setTopUpState(PROVIDER, t.token, "settled_cleanup_pending");

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({ success: true, cleared: "cleanup_only" });
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toEqual([]);
    expect(receiveToken).not.toHaveBeenCalled();
    expect(checkTokenProofsSpent).not.toHaveBeenCalled();
  });

  it("reports a successful reclaim as reclaimed, not as proof-state settlement", async () => {
    const checkTokenProofsSpent = vi.fn<CheckTokenProofsSpent>(
      async () => new Set(SECRETS)
    );
    const t = await pendingRow({ checkTokenProofsSpent });
    vi.spyOn(t.wallet, "receiveToken").mockResolvedValue({
      success: true,
      amount: 10,
      unit: "sat",
    });

    const result = await t.manager.recoverPendingTopUp(PROVIDER, t.token);

    expect(result).toMatchObject({ success: true, cleared: "reclaimed" });
    expect(checkTokenProofsSpent).not.toHaveBeenCalled();
    expect(t.storage.getXcashuTokensForBaseUrl(PROVIDER)).toEqual([]);
  });
});
