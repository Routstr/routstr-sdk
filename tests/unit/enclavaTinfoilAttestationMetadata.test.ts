import { afterEach, expect, it, vi } from "vitest";
import { getAttestationMetadata, setAttestationMetadata } from "../../client/attestationMetadata";
import { clearTinfoilClientCache, fetchTinfoilPreservingPlaintextErrors } from "../../client/TinfoilSecure";

const baseUrl = "https://enclava.test";
vi.mock("tinfoil", () => ({
  SecureClient: class {
    async ready() {}
    getVerificationDocument() { return { hpkePublicKey: "test-pubkey" }; }
    getBaseURL() { return baseUrl; }
    getEnclaveURL() { return null; }
  },
}));
vi.mock("ehbp", () => ({
  Identity: {
    async fromPublicKeyHex() {
      return {
        encryptRequestWithContext(request: Request) { return { request, context: {} }; },
      };
    },
  },
  PROTOCOL: { RESPONSE_NONCE_HEADER: "Ehbp-Response-Nonce" },
  async extractSessionRecoveryToken() { return "session-token"; },
  async decryptResponseWithToken() { return Response.json({ id: "decrypted" }); },
}));

afterEach(clearTinfoilClientCache);

it("preserves the verified provider TLS appraisal when EHBP replaces the Response", async () => {
  const attestation = {
    bundle_sha256: "a".repeat(64),
    policy_sha256: "b".repeat(64),
    channel_spki_sha256: "c".repeat(64),
  };
  const wire = new Response("opaque", { headers: { "Ehbp-Response-Nonce": "nonce" } });
  setAttestationMetadata(wire, attestation);
  const providerFetch = vi.fn(async () => wire);
  const response = await fetchTinfoilPreservingPlaintextErrors({
    baseUrl, providerFetch, userCacheSecret: "test-secret",
  }, `${baseUrl}/v1/chat/completions`, { method: "POST", body: "{}" });
  expect(providerFetch).toHaveBeenCalledOnce();
  expect(response).not.toBe(wire);
  expect(await response.json()).toEqual({ id: "decrypted" });
  expect(getAttestationMetadata(response)).toEqual(attestation);
});
