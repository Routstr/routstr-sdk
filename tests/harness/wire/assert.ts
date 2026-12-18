import { canonicalModelPath } from "../../../utils/modelPaths";
import type { ProviderManager } from "../../../client/ProviderManager";

export { canonicalModelPath as canon };

/** Cooldown entries as sorted `[baseUrl, modelId, modelPath]` tuples. A cooldown
 * that is not path-scoped has `null` as its modelPath (the SDK leaves it unset). */
export function cooldowns(pm: ProviderManager) {
  return pm
    .getProvidersOnCooldown()
    .map((entry) => [entry.baseUrl, entry.modelId, entry.modelPath ?? null] as const)
    .sort((a, b) => `${a}`.localeCompare(`${b}`));
}

export type Outcome =
  | {
      kind: "resolved";
      status: number;
      /** True when the SDK returned the upstream error verbatim. */
      passthrough: boolean;
      /** `error.type` from the body, if it parsed as the provider envelope. */
      type?: string;
      body: string;
      response: Response;
    }
  | { kind: "rejected"; errName: string; message: string; error: unknown };

/**
 * Settle a routed request into something assertable. Some status classes come
 * back as a passthrough `Response` and others are rethrown (see the reviewed
 * plan §3.3), so tests that only care that the error is visible use this.
 */
export async function outcome(promise: Promise<Response>): Promise<Outcome> {
  try {
    const response = await promise;
    const body = await response
      .clone()
      .text()
      .catch(() => "<unreadable>");
    let type: string | undefined;
    try {
      type = JSON.parse(body)?.error?.type;
    } catch {
      /* not a JSON envelope */
    }
    return {
      kind: "resolved",
      status: response.status,
      passthrough: !!(response as { passthrough?: boolean }).passthrough,
      type,
      body: body.slice(0, 300),
      response,
    };
  } catch (error: any) {
    return {
      kind: "rejected",
      errName: error?.constructor?.name ?? "Error",
      message: String(error?.message).slice(0, 300),
      error,
    };
  }
}

/** One-line rendering of an {@link Outcome}, for failure messages. */
export function show(o: Outcome): string {
  return o.kind === "resolved"
    ? `resolved ${o.status}${o.passthrough ? " passthrough" : ""}${o.type ? ` type=${o.type}` : ""}`
    : `rejected ${o.errName}: ${o.message}`;
}
