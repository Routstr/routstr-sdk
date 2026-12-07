/**
 * Cross-entrypoint error identity.
 *
 * `tsup` is configured with `splitting: false`, so `index`, `node` and `bun`
 * each carry their own copy of every class. `instanceof` therefore silently
 * fails whenever an error crosses an entrypoint boundary, and on the funds
 * path it fails open. A `Symbol.for` brand lives in the global symbol
 * registry, so every copy of the SDK agrees on the key.
 */

export const BRAND_PREFIX = "@routstr/sdk/";

/** The registry-symbol used to brand an instance of `cls`. */
export function brand(cls: string): symbol {
  return Symbol.for(BRAND_PREFIX + cls);
}

/** Mark an error instance as an instance of `cls` for cross-bundle checks. */
export function markError(error: object, cls: string): void {
  Object.defineProperty(error, brand(cls), {
    value: true,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

/** True when this object was constructed by any copy of the class `cls`. */
export function hasBrand(e: unknown, cls: string): boolean {
  return typeof e === "object" && e !== null && (e as Record<symbol, unknown>)[brand(cls)] === true;
}

/**
 * Brand first, `name` second. The name fallback only exists for errors that
 * were reconstructed from logs or JSON, where the symbol cannot survive.
 */
export function matchesError(e: unknown, cls: string): boolean {
  if (typeof e !== "object" || e === null) return false;
  return hasBrand(e, cls) || (e as { name?: unknown }).name === cls;
}
