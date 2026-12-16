import type { WalletAdapter } from "./interfaces";

/**
 * Sends from one wallet run one at a time. A send holds its proofs while the
 * swap is at the mint, and the wallet reports only proofs nobody holds, so an
 * overlapping send would read a funded wallet as empty. Keyed by the adapter
 * because routstrd builds a new BalanceManager for every request.
 */
const walletSendQueues = new WeakMap<WalletAdapter, Promise<unknown>>();

export function runWalletSend<T>(
  walletAdapter: WalletAdapter,
  send: () => Promise<T>
): Promise<T> {
  const previous = walletSendQueues.get(walletAdapter) ?? Promise.resolve();
  const current = previous.then(send);
  walletSendQueues.set(walletAdapter, current.catch(() => {}));
  return current;
}

/** Resolve after every send already queued for this wallet has settled. */
export function waitForWalletSends(walletAdapter: WalletAdapter): Promise<unknown> {
  return walletSendQueues.get(walletAdapter) ?? Promise.resolve();
}
