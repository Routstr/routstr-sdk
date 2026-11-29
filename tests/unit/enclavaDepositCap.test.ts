import { describe, expect, it, vi } from "vitest";
import { BalanceManager } from "../../wallet/BalanceManager";
import type { WalletAdapter } from "../../wallet/interfaces";
import { createMemoryDriver, createSdkStore, createStorageAdapterFromStore } from "../../storage";
import { noopLogger } from "../../core/types";

const mintUrl = "https://mint.invalid";
const baseUrl = "https://tee.invalid/";
const token = "sk-key";

async function setup(availableMsat = 0) {
  const sdk = createSdkStore({ driver: createMemoryDriver() });
  await sdk.hydrate;
  const storage = createStorageAdapterFromStore(sdk.store);
  const sendToken = vi.fn<WalletAdapter["sendToken"]>(async (_mint, amount, _key, persist) => {
    const sent = `cashu-${amount}`;
    await persist?.(sent);
    return sent;
  });
  const wallet: WalletAdapter = {
    getBalances: async () => ({ [mintUrl]: 1000 }),
    getMintUnits: () => ({ [mintUrl]: "sat" }),
    getActiveMintUrl: () => mintUrl,
    sendToken,
    receiveToken: vi.fn(async () => ({ success: true, amount: 0, unit: "sat" as const })),
  };
  const posted: string[] = [];
  const manager = new BalanceManager(wallet, storage, undefined, undefined, noopLogger, () => async (_url, init) => {
    if (!init?.body) return Response.json({ balance: availableMsat, api_key: token });
    posted.push(JSON.parse(String(init.body)).cashu_token);
    return Response.json({});
  });
  const amounts = () => sendToken.mock.calls.map(([, amount]) => amount);
  return { manager, amounts, posted };
}

const options = { mintUrl, baseUrl, token, requiredSats: 5, targetSats: 10,
  minimumDeposit: 0, minimumFraction: 0, maxDepositSats: 10 };

describe("automatic provider deposit cap", () => {
  it("permits a fractional shortfall only up to the rounded mint amount", async () => {
    const { manager, amounts, posted } = await setup(101);
    await expect(manager.ensureBalance(options)).resolves.toMatchObject({ success: true, toppedUpAmount: 10 });
    expect(amounts()).toEqual([10]);
    expect(posted).toEqual(["cashu-10"]);
  });

  it.each([9, 0, -1, 9.9, Infinity, NaN])("blocks new mint work under cap %s", async (maxDepositSats) => {
    const { manager, amounts, posted } = await setup(101);
    await expect(manager.ensureBalance({ ...options, maxDepositSats })).resolves.toMatchObject({ success: false });
    expect(amounts()).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("allows a funded key with a zero deposit cap", async () => {
    const { manager, amounts, posted } = await setup(10_000);
    await expect(manager.ensureBalance({ ...options, maxDepositSats: 0 })).resolves.toMatchObject({ success: true, toppedUpAmount: 0 });
    expect(amounts()).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("blocks a batch whose individually valid contributions jointly exceed the cap", async () => {
    const { manager, amounts, posted } = await setup();
    const topUp = { mintUrl, baseUrl, token, amount: 5.01, maxDepositSats: 10 };
    const results = await Promise.all([manager.topUp(topUp), manager.topUp(topUp)]);
    expect(results).toEqual([expect.objectContaining({ success: false }), expect.objectContaining({ success: false })]);
    expect(amounts()).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("merges capped contributions at their final rounded amount when within the cap", async () => {
    const { manager, amounts, posted } = await setup();
    const topUp = { mintUrl, baseUrl, token, amount: 4.8, maxDepositSats: 10 };
    const results = await Promise.all([manager.topUp(topUp), manager.topUp(topUp)]);
    expect(results.map(result => result.toppedUpAmount)).toEqual([10, 10]);
    expect(amounts()).toEqual([10]);
    expect(posted).toEqual(["cashu-10"]);
  });

  it("does not combine a capped top-up with an uncapped manual deposit", async () => {
    const { manager, amounts, posted } = await setup();
    const manual = { mintUrl, baseUrl, token, amount: 20 };
    const capped = { mintUrl, baseUrl, token, amount: 9.9, maxDepositSats: 10 };
    await expect(Promise.all([manager.topUp(manual), manager.topUp(capped)])).resolves.toEqual([
      expect.objectContaining({ success: true, toppedUpAmount: 20 }),
      expect.objectContaining({ success: true, toppedUpAmount: 10 }),
    ]);
    expect(amounts()).toEqual([20, 10]);
    expect(posted).toEqual(["cashu-20", "cashu-10"]);
  });
});
