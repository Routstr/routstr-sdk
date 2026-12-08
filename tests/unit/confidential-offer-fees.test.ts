/**
 * The signed offer's fees: each absent (0) or a non-negative integer, and the
 * abandon fee never below the session fee (PROTOCOL-V3.md §12.1, §12.8). An
 * offer that breaks it is malformed and refused before any setup.
 */

import { describe, expect, it } from "vitest";
import { validateOfferShape, verifyConfidentialOffer } from "../../client/confidential/offer";
import { OfferMalformedError } from "../../client/confidential/errors";
import { BOTH, NODE_PUB, signedV3Offer, v3OfferFields } from "./fixtures/v3";

const shape = (fees: Record<string, unknown>) => () => validateOfferShape(v3OfferFields({ ...BOTH, ...fees }));
const verify = (fees: Record<string, unknown>) => () =>
  verifyConfidentialOffer(signedV3Offer({ ...BOTH, ...fees }), { pinnedPubkeys: [NODE_PUB], trustedHosts: ["*.venice.ai"] });
const malformed = (re: RegExp) => (e: unknown) => e instanceof OfferMalformedError && e.code === "offer_malformed" && re.test(e.message);

describe("the offer's fees", () => {
  it("accepts an abandon fee at or above the session fee, either absent", () => {
    for (const fees of [
      {},
      { session_fee_msat: 0, abandon_fee_msat: 0 },
      { session_fee_msat: 1000, abandon_fee_msat: 1000 },
      { session_fee_msat: 1000, abandon_fee_msat: 1500 },
      { abandon_fee_msat: 1500 },
    ]) {
      expect(shape(fees)).not.toThrow();
      expect(verify(fees)).not.toThrow();
    }
  });

  it("refuses an abandon fee below the session fee (absent counts as 0)", () => {
    for (const fees of [
      { session_fee_msat: 1000, abandon_fee_msat: 999 },
      { session_fee_msat: 1000, abandon_fee_msat: 0 },
      { session_fee_msat: 1000 },
    ]) {
      expect(shape(fees)).toThrow(OfferMalformedError);
      expect(shape(fees)).toThrow(/abandon_fee_msat \d+ is below offer\.session_fee_msat 1000/);
      let err: unknown;
      try {
        verify(fees)();
      } catch (e) {
        err = e;
      }
      expect(malformed(/below/)(err)).toBe(true);
    }
  });

  it("still refuses a fee that is not a non-negative integer", () => {
    for (const bad of [-1, 1.5, "1000", null]) {
      expect(shape({ session_fee_msat: bad, abandon_fee_msat: 2000 })).toThrow(/session_fee_msat is not a non-negative integer/);
      expect(shape({ abandon_fee_msat: bad })).toThrow(/abandon_fee_msat is not a non-negative integer/);
    }
  });
});
