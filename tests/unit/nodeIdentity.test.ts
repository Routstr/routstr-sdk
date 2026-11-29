import { describe, expect, it } from "vitest";
import {
  isNodeIdentityKey,
  isUrlIdentityKey,
  nodeIdentityKey,
  nodeNpubFromPubkey,
  nodePubkeyFromNpub,
  normalizeNodeNpub,
  npubFromIdentityKey,
  providerIdentityKey,
  urlFromIdentityKey,
  urlIdentityKey,
} from "../../core/nodeIdentity";

const HEX =
  "4ad6fa2d16e2a9b576c863b4cf7404a70d4dc320c0c447d10ad6ff58993eacc8";
const NPUB =
  "npub1ftt05tgku25m2akgvw6v7aqy5ux5mseqcrzy05g26ml43xf74nyqsredsh";

describe("node identity", () => {
  it("normalises npub and hex spellings to the same npub", () => {
    expect(normalizeNodeNpub(NPUB)).toBe(NPUB);
    expect(normalizeNodeNpub(HEX)).toBe(NPUB);
    expect(normalizeNodeNpub(HEX.toUpperCase())).toBe(NPUB);
    expect(normalizeNodeNpub(` ${NPUB} `)).toBe(NPUB);
  });

  it("rejects anything that is not a public node identity", () => {
    // An nsec is a secret key; it must never become a routing identity.
    expect(
      normalizeNodeNpub(
        "nsec1ftt05tgku25m2akgvw6v7aqy5ux5mseqcrzy05g26ml43xf74nyqsvl29d"
      )
    ).toBeNull();
    expect(normalizeNodeNpub("")).toBeNull();
    expect(normalizeNodeNpub(undefined)).toBeNull();
    expect(normalizeNodeNpub("npub1notvalid")).toBeNull();
    expect(normalizeNodeNpub("a".repeat(63))).toBeNull();
    expect(normalizeNodeNpub("https://provider.example/")).toBeNull();
  });

  it("round-trips between npub and hex", () => {
    expect(nodePubkeyFromNpub(NPUB)).toBe(HEX);
    expect(nodePubkeyFromNpub(HEX)).toBe(HEX);
    expect(nodeNpubFromPubkey(HEX)).toBe(NPUB);
    expect(nodePubkeyFromNpub("not-a-key")).toBeNull();
  });

  it("builds distinguishable node and URL identity keys", () => {
    const nodeKey = nodeIdentityKey(NPUB);
    const urlKey = urlIdentityKey("https://provider.example");

    expect(nodeKey).toBe(`node:${NPUB}`);
    expect(urlKey).toBe("url:https://provider.example/");
    expect(isNodeIdentityKey(nodeKey)).toBe(true);
    expect(isNodeIdentityKey(urlKey)).toBe(false);
    expect(isUrlIdentityKey(urlKey)).toBe(true);
    expect(npubFromIdentityKey(nodeKey)).toBe(NPUB);
    expect(npubFromIdentityKey(urlKey)).toBeNull();
    expect(urlFromIdentityKey(urlKey)).toBe("https://provider.example/");
    expect(urlFromIdentityKey(nodeKey)).toBeNull();

    expect(providerIdentityKey("https://provider.example", NPUB)).toBe(nodeKey);
    expect(providerIdentityKey("https://provider.example")).toBe(urlKey);
  });
});
