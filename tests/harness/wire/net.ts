import { http, HttpResponse, type HttpHandler } from "msw";
import { setupServer } from "msw/node";
import {
  canonicalModelPath,
  DEEPSEEK_AUTO_MODEL_ID,
  DEEPSEEK_AUTO_NODE_URLS,
  MODEL_PATH_HEADER,
} from "../../../utils/modelPaths";
import { render, reply, type Reply } from "./replies";

/** The three API surfaces this harness mocks. */
export type Surface = "chat" | "messages" | "responses";

export const SURFACE_PATH: Record<Surface, string> = {
  chat: "v1/chat/completions",
  messages: "v1/messages",
  responses: "v1/responses",
};

export const SURFACES = Object.keys(SURFACE_PATH) as Surface[];

/**
 * Model-path selectors the auto-pin nodes are known to advertise. Only used by
 * the `/v1/models/paths` handler and by `route` matching in the rule table, so
 * a test that stays unpinned never notices them.
 */
export const DEEPSEEK_ROUTES: Record<string, string> = {
  ds: "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=deepseek",
  fw: "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=fireworks",
};

export interface NodeSpec {
  /** Defaults to the URL's host, which is also how rules address the node. */
  name?: string;
  url: string;
  /** route name -> model-path selector, e.g. `{ ds: "url=…&endpoint=deepseek" }`. */
  routes?: Record<string, string>;
}

export interface NetNode {
  name: string;
  /** Always normalised to a trailing slash, like `ProviderManager`'s baseUrl. */
  url: string;
  routes: Record<string, string>;
}

export interface NetOptions {
  /** Defaults to the first two {@link DEEPSEEK_AUTO_NODE_URLS}. */
  nodes?: NodeSpec[];
  modelId?: string;
  /** Balance `GET /v1/wallet/info` reports. Defaults to a large number. */
  walletBalance?: number;
}

/** A fault to inject: any field left out is a wildcard. */
export interface Rule {
  /** Node name, host or URL. */
  node?: string;
  surface?: Surface;
  /** Route name from the node's `routes` table (`canonicalModelPath` matched). */
  route?: string;
  /** How many requests this rule answers before it stops matching. */
  times?: number;
  reply: Reply;
}

export interface Hop {
  node: string;
  surface: Surface;
  route: string | null;
  path: string;
  model?: string;
  stream?: unknown;
  auth: string | null;
  headers: Record<string, string>;
}

/** Specs for the real auto-pin nodes, most-preferred first. */
export function autoNodes(count = 2): NodeSpec[] {
  return DEEPSEEK_AUTO_NODE_URLS.slice(0, count).map((url) => ({ url, routes: DEEPSEEK_ROUTES }));
}

function makeNode(spec: NodeSpec): NetNode {
  const url = spec.url.endsWith("/") ? spec.url : `${spec.url}/`;
  return { name: spec.name ?? new URL(url).host, url, routes: spec.routes ?? {} };
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/**
 * A fake fleet of routstr nodes behind MSW, plus a rule table for injecting
 * faults. One-liner usage:
 *
 * ```ts
 * const net = createNet();                       // ai.redsh1ft.com + routstr.otrta.me
 * useWire(net);                                  // listen / guard / cleanup
 * net.error("ai.redsh1ft.com", "messages", 402); // this node 402s on /v1/messages
 * const w = await createWorld(net);
 * const res = await w.send({ surface: "messages", to: "ai.redsh1ft.com" });
 * ```
 *
 * The server is built with `onUnhandledFrame: "error"` (the string form — the v2
 * `onUnhandledRequest` name is silently ignored, and a throwing callback turns
 * into a 500 response instead). Requests that no handler claims are recorded and
 * fail the test in {@link useWire}.
 */
export function createNet(options: NetOptions = {}) {
  const modelId = options.modelId ?? DEEPSEEK_AUTO_MODEL_ID;
  const nodes = (options.nodes ?? autoNodes()).map(makeNode);
  const rules: Array<Rule & { node?: string; used: number }> = [];
  const hops: Hop[] = [];
  const wallet: string[] = [];
  const infos: string[] = [];
  const unhandled: string[] = [];
  const handlerErrors: unknown[] = [];

  /** Resolve a node by name, host or URL. Throws with the known names. */
  function node(ref: string): NetNode {
    const found = nodes.find((n) => n.name === ref || n.url === ref || n.url === `${ref.replace(/\/$/, "")}/`);
    if (!found) {
      throw new Error(`[wire] unknown node "${ref}" — known nodes: ${nodes.map((n) => n.name).join(", ")}`);
    }
    return found;
  }

  /** Route name for the model-path selector a request carried, if any. */
  function routeName(target: NetNode, selector: string | null): string | null {
    if (!selector) return null;
    const canonical = canonicalModelPath(selector);
    const match = Object.entries(target.routes).find(([, s]) => canonicalModelPath(s) === canonical);
    return match?.[0] ?? `?${selector}`;
  }

  /**
   * G3: a handler that throws becomes a 500 "Unhandled Exception" response,
   * which the SDK reads as a node failure — so a harness bug could otherwise
   * make a failover test pass. Record it and let `useWire` fail the test.
   */
  async function guarded<T>(fn: () => T | Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      handlerErrors.push(error);
      throw error;
    }
  }

  function take(surface: Surface, target: NetNode, route: string | null): Rule | undefined {
    const rule = rules.find(
      (r) =>
        (r.node === undefined || r.node === target.name) &&
        (r.surface === undefined || r.surface === surface) &&
        (r.route === undefined || r.route === route) &&
        (r.times === undefined || r.used < r.times),
    );
    if (rule) rule.used++;
    return rule;
  }

  const handlers: HttpHandler[] = nodes.flatMap((n) => [
    http.get(`${n.url}v1/models/paths`, () =>
      HttpResponse.json({
        data: [
          {
            id: modelId,
            paths: Object.values(n.routes).map((path) => ({
              path,
              model: { sats_pricing: { prompt: 0.001, completion: 0.001, max_cost: 5 } },
            })),
          },
        ],
        updated_at: null,
      }),
    ),
    http.get(`${n.url}v1/wallet/info`, ({ request }) => {
      infos.push(`${n.name}:info`);
      return HttpResponse.json({
        api_key: request.headers.get("authorization")?.slice(7),
        balance: options.walletBalance ?? 1_000_000_000,
        reserved: 0,
      });
    }),
    http.post(`${n.url}v1/wallet/topup`, () => {
      wallet.push(`${n.name}:topup`);
      return HttpResponse.json({ msats: 10_000 });
    }),
    http.post(`${n.url}v1/wallet/refund`, () => {
      wallet.push(`${n.name}:refund`);
      return HttpResponse.json({ token: "cashuBrefund", sats: 5 });
    }),
    ...SURFACES.map((surface) =>
      http.post(`${n.url}${SURFACE_PATH[surface]}`, ({ request }) =>
        guarded(async () => {
          // Clone before reading: the handler still needs the body (G5).
          const body = (await request
            .clone()
            .json()
            .catch(() => undefined)) as { model?: string; stream?: unknown } | undefined;
          const route = routeName(n, request.headers.get(MODEL_PATH_HEADER));
          hops.push({
            node: n.name,
            surface,
            route,
            path: new URL(request.url).pathname,
            model: body?.model,
            stream: body?.stream,
            auth: request.headers.get("authorization"),
            headers: headersToRecord(request.headers),
          });
          const rule = take(surface, n, route);
          return render(rule ? rule.reply : reply.ok());
        }),
      ),
    ),
  ]);

  const server = setupServer(...handlers);
  server.events.on("request:unhandled", ({ request }) => {
    unhandled.push(`${request.method} ${request.url}`);
  });

  const net = {
    server,
    nodes,
    modelId,

    /** G1: fatal unmocked egress, string form only. Use this instead of `server.listen`. */
    listen() {
      server.listen({ onUnhandledFrame: "error" });
    },

    node,

    /** Inject a fault. The first rule that matches and still has uses left wins. */
    on(rule: Rule) {
      rules.push({ ...rule, node: rule.node === undefined ? undefined : node(rule.node).name, used: 0 });
      return net;
    },

    /**
     * Sugar for the common case: "make node X return <status> on <surface>".
     * Pass a {@link Reply} instead of a status for anything richer.
     */
    error(nodeRef: string, surface: Surface, fault: number | Reply = 500) {
      return net.on({ node: nodeRef, surface, reply: typeof fault === "number" ? reply.status(fault) : fault });
    },

    /** Nodes hit, in order — the routing decision as one value. */
    trail: () => hops.map((h) => (h.route ? `${h.node}:${h.route}` : h.node)),

    hops,
    /** Wallet side effects in order, e.g. `["ai.redsh1ft.com:refund"]`. */
    wallet,
    /** `GET /v1/wallet/info` reads, kept separate from {@link wallet}. */
    infos,
    handlerErrors,
    /** Requests no handler claimed (the `request:unhandled` event log). */
    unhandled,

    /** Take (and clear) the unmatched requests recorded so far. */
    leaked() {
      return unhandled.splice(0, unhandled.length);
    },

    /** Take (and clear) the recorded handler exceptions. */
    takeHandlerErrors() {
      return handlerErrors.splice(0, handlerErrors.length);
    },

    /** Clear rules, recorders and per-test handlers. Returns the leaked requests. */
    reset() {
      const leaked = net.leaked();
      rules.length = 0;
      hops.length = 0;
      wallet.length = 0;
      infos.length = 0;
      server.resetHandlers();
      return leaked;
    },  };

  return net;
}

export type Net = ReturnType<typeof createNet>;
