/**
 * Provider node identity.
 *
 * A Routstr node is identified by its Nostr key (npub), not by the domain it
 * happens to answer on. A node may move from one hostname to another, or
 * advertise a clearnet and an onion endpoint at the same time; the npub is
 * what stays constant, and every piece of state that belongs to the operator
 * (wallet keys, user enable/disable intent, caches) is attached to it.
 *
 * The URL remains the *transport*: requests still go to a base URL, and the
 * URL is what the HTTP layer sees. Identity helpers below translate between
 * the two so callers never have to guess whether two URLs are the same node.
 *
 * Nodes that have not announced a npub (a manually configured URL, or a
 * directory entry without a pubkey) keep the URL as their identity. That is a
 * fallback, not the model: `url:<baseUrl>` keys are only used when there is no
 * npub to attach to.
 */

import {
  decodePointer,
  npubEncode,
} from "applesauce-core/helpers";

/** Bech32 `npub1...` form. Canonical, human-readable node identity. */
export type NodeNpub = string;
/** 64-character lowercase hex public key (Nostr event `pubkey`). */
export type NodePubkey = string;

/**
 * Stable key for identity-scoped state: `node:<npub>` when the node is known,
 * `url:<normalized base url>` otherwise.
 */
export type ProviderIdentityKey = string;

export const NODE_IDENTITY_PREFIX = "node:";
export const URL_IDENTITY_PREFIX = "url:";

const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/;

/**
 * Normalise a provider base URL the same way the rest of the SDK does: a
 * single trailing slash. Do not lowercase or strip ports — stored keys and
 * request URLs must stay byte-identical to what discovery produced.
 */
export const normalizeBaseUrl = (baseUrl: string): string =>
  baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;

/** True for a 64-character lowercase hex public key. */
export const isHexPubkey = (value: string): boolean =>
  HEX_PUBKEY_RE.test(value);

/**
 * Normalise any accepted node identity spelling (`npub1...` or hex pubkey)
 * to a bech32 npub. Returns null for anything else, including nsec and
 * nprofile: a node identity is a public key, and accepting a secret key here
 * would let a paste silently become a routing identity.
 */
export const normalizeNodeNpub = (
  value: string | null | undefined
): NodeNpub | null => {
  const trimmed = value?.trim();
  if (!trimmed) return null;

  if (isHexPubkey(trimmed.toLowerCase())) {
    return npubEncode(trimmed.toLowerCase());
  }

  const lower = trimmed.toLowerCase();
  if (!lower.startsWith("npub1")) return null;

  try {
    const decoded = decodePointer(lower);
    if (decoded.type !== "npub") return null;
    return npubEncode(decoded.data);
  } catch {
    return null;
  }
};

/** Hex pubkey for an npub (or a hex pubkey passed through). Null if invalid. */
export const nodePubkeyFromNpub = (
  value: string | null | undefined
): NodePubkey | null => {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (isHexPubkey(trimmed.toLowerCase())) return trimmed.toLowerCase();
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith("npub1")) return null;

  try {
    const decoded = decodePointer(lower);
    return decoded.type === "npub" ? decoded.data.toLowerCase() : null;
  } catch {
    return null;
  }
};

/** Bech32 npub for a hex pubkey. Null if the value is not a hex pubkey. */
export const nodeNpubFromPubkey = (
  value: string | null | undefined
): NodeNpub | null => normalizeNodeNpub(value);

/** Identity key for a node with a known npub. */
export const nodeIdentityKey = (npub: NodeNpub): ProviderIdentityKey =>
  `${NODE_IDENTITY_PREFIX}${npub}`;

/** Fallback identity key for a node with no known npub. */
export const urlIdentityKey = (baseUrl: string): ProviderIdentityKey =>
  `${URL_IDENTITY_PREFIX}${normalizeBaseUrl(baseUrl)}`;

/** True for a `node:<npub>` identity key. */
export const isNodeIdentityKey = (key: string): boolean =>
  key.startsWith(NODE_IDENTITY_PREFIX);

/** True for a `url:<baseUrl>` identity key. */
export const isUrlIdentityKey = (key: string): boolean =>
  key.startsWith(URL_IDENTITY_PREFIX);

/**
 * npub encoded in an identity key, or null when the key is URL-scoped.
 * `node:` keys are the only ones that survive a domain change.
 */
export const npubFromIdentityKey = (key: string): NodeNpub | null =>
  isNodeIdentityKey(key) ? key.slice(NODE_IDENTITY_PREFIX.length) : null;

/** Base URL encoded in a `url:` identity key, or null for node keys. */
export const urlFromIdentityKey = (key: string): string | null =>
  isUrlIdentityKey(key) ? key.slice(URL_IDENTITY_PREFIX.length) : null;

/** Pick the identity key for a URL, preferring the node's npub when known. */
export const providerIdentityKey = (
  baseUrl: string,
  npub?: NodeNpub | null
): ProviderIdentityKey =>
  npub ? nodeIdentityKey(npub) : urlIdentityKey(baseUrl);
