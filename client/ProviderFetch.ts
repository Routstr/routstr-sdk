import { hasBrand, markError } from "../core/errorBrand";

/** Transport for a provider request that can carry prompt, credential or payment bytes. */
export type ProviderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type ProviderFetchResolver = (baseUrl: string) => ProviderFetch;

/**
 * Optional callback a transport invokes once the request bytes are being
 * committed (or, for the ambient fetch, the dispatch is handed to the runtime).
 *
 * Used to keep a no-headers timeout attributable: an attested transport spends
 * time appraising a TLS channel before sending anything, and a caller/own
 * deadline that expires before that point must not be read as a model stall.
 * Symbol.for so independently bundled entrypoints agree on the key, and a
 * symbol so fetch option validation (`Object.keys(init)`) never treats it as
 * an unknown field.
 */
export const PROVIDER_SUBMITTED = Symbol.for("@routstr/sdk:providerSubmitted");
export type ProviderSubmittedNotifier = () => void;

/** Internal SDK deadline: unlike caller cancellation, eligible for pre-write failover. */
export class ProviderDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    markError(this, "ProviderDeadlineError");
    this.name = "TimeoutError";
  }
}

/**
 * Proves no bytes from this provider HTTP request could have been written.
 * An SDK-owned deadline can carry this proof only when the transport observes
 * it before submission. A caller cancellation or an ambiguous/post-submission
 * failure must not receive this type. Routing may fail over on this proof;
 * wallet code may release unsent state, but must not infer that from a raw timeout.
 */
export class ProviderPrewriteError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    markError(this, "ProviderPrewriteError");
    this.name = "ProviderPrewriteError";
  }
}

function providerUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch (cause) {
    throw new ProviderPrewriteError("Invalid provider request URL", { cause });
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new ProviderPrewriteError("Provider requests require an HTTP(S) URL without userinfo");
  }
  return url;
}

/** Resolve the dispatch URL independently of the base URL and never follow redirects. */
export function guardedProviderFetch(baseUrl: string, fetchImpl: ProviderFetch): ProviderFetch {
  const expected = providerUrl(baseUrl).origin;
  return async (input, init) => {
    const request = typeof input === "string" || input instanceof URL ? undefined : input;
    const url = providerUrl(request?.url ?? (input as string | URL));
    if (url.origin !== expected) {
      throw new ProviderPrewriteError("Provider request must use the selected origin");
    }
    return fetchImpl(request ?? url.href, { ...init, redirect: "manual" });
  };
}

export const ambientProviderFetch: ProviderFetchResolver = baseUrl =>
  guardedProviderFetch(baseUrl, (input, init) => {
    const notify = (init as Record<PropertyKey, unknown> | undefined)?.[PROVIDER_SUBMITTED];
    // An already-aborted signal means the deadline expired during pre-dispatch
    // work: nothing was sent, so do not stamp the submission time.
    if (typeof notify === "function" && !init?.signal?.aborted) {
      (notify as ProviderSubmittedNotifier)();
    }
    return globalThis.fetch(input, init);
  });

/** Do not match arbitrary TimeoutError names: only an SDK deadline carries this brand. */
export function isProviderDeadlineError(error: unknown): error is ProviderDeadlineError {
  return hasBrand(error, "ProviderDeadlineError");
}

/** Only a branded transport error is evidence that a paid request was not sent. */
export function isProviderPrewriteError(error: unknown): error is ProviderPrewriteError {
  return hasBrand(error, "ProviderPrewriteError");
}
