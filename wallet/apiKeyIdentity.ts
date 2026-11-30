/**
 * Node-side identity of a provider credential.
 *
 * routstr-core keys its `ApiKey` row by `sk-<sha256(bearer)>`. A bootstrap
 * Cashu token and the `sk-…` form the node promotes it to are therefore the
 * *same row* with one balance; two different `sk-…` values are different rows
 * with separate balances. Identity adoption must merge the former and never
 * collapse the latter.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/** Canonical row identity for a stored provider credential. */
export const refundKeyIdentity = (key: string): string =>
  key.startsWith("cashu") ? `sk-${bytesToHex(sha256(utf8ToBytes(key)))}` : key;
