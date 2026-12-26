/**
 * The pool of confidential connections (PROTOCOL-V3.md §9).
 *
 * A connection costs one two-party handshake (the 2PC preprocessing, π_NK).
 * A framing-`"2"` connection then serves requests one at a time; a
 * framing-`"1.1"` connection serves one. The pool keeps what a process has,
 * by key (node, credential, `reuseScope`; §9.1):
 *
 * - **Open connections** (framing `"2"`). A request takes an idle live one of
 *   its key, otherwise an armed spare, otherwise it opens another (requests on
 *   one connection are sequential, so overlapping requests need a connection
 *   each), up to `maxConnectionsPerKey` and `maxConnections`; beyond that it
 *   waits for one to become free. A connection is kept after a settled 2xx
 *   request and after a refused request. It is closed `idleMarginMs` before
 *   the node's idle limit (the signed offer's `idle_timeout_s`, counted from
 *   the last settlement), after `maxRequestsPerConnection` requests (at most
 *   the offer's `h2.max_requests`), before the offer's `h2.max_lifetime_s`,
 *   and whenever it fails.
 * - **Armed spares** (pre-warm, §9.2; both framings). An armed connection has
 *   its deposit held and its 2PC preprocessing, key share and proof-channel
 *   correlations done; it is bound to the credential only, and the sidecar has
 *   no provider connection for it. Framing `"1.1"`: one spare per key while
 *   the key has traffic. Framing `"2"`: one spare per key whose requests
 *   overlapped within `activityWindowMs` (one found every open connection of
 *   the key in use), while every open connection of it is busy, so the next
 *   burst does not wait for a 2PC; a client that sends one request at a time
 *   gets none, and a spare that ages out unused is not replaced before the
 *   key's requests overlap again. A spare that is never used costs the connection deposit:
 *   keys are armed only after one of their requests settled, only for nodes
 *   whose deposit is at most `prewarm.maxDepositMsat`, and a spare is retired
 *   when its key had no request for `activityWindowMs` or it reaches
 *   `maxAgeMs` (the node ends an armed connection after 600 s). A node that
 *   is full may close an unused connection older than its minimum age for a
 *   newer setup (`closed` `evicted`, `unused: true`, §8.4; its deposit is
 *   released for a lone spare, charged for an address holding many): the
 *   pool then arms no spare for that node for `NODE_FULL_MS`.
 * - **Bad marks** (§2.3). A node whose framing-`"2"` connection failed to
 *   open is marked for 10 minutes; its requests use `"1.1"` meanwhile.
 *
 * A pooled connection is a cache, never a promise: it may be dead when a
 * request arrives. The transport then runs the request on a fresh one, as
 * long as nothing of it was released towards the provider.
 *
 * Linkability: the requests of one connection share a TLS connection to the
 * provider and a connection with the node, so both can tell they come from
 * one client. The key's scope is the caller's tool to separate what must not
 * be linked: a scope never shares a connection with another.
 */

import { createHash } from "node:crypto";
import { ConfidentialTimeoutError, ConnectionDepositError } from "./errors";
import type { ConfidentialConnection } from "./connection";
import type { ConfidentialFraming } from "./offer";

/**
 * No connection became free within `acquireTimeoutMs`: the pool's own limits,
 * never a failure of the node or of a framing (no §2.3 fallback, no bad mark).
 */
export class PoolBusyError extends ConfidentialTimeoutError {
  constructor(message: string) {
    super(message);
    this.name = "PoolBusyError";
  }
}

export interface Http2Options {
  /**
   * Which requests may share a framing-`"2"` connection (and so be linked to
   * each other by the provider and the node):
   * - `shared` (default): requests to one node with one credential and one
   *   `reuseScope`;
   * - `none`: every request opens its own connection, closed when it settles.
   * The node links requests by their credential in any mode; the provider
   * sees the node's key, and a connection tells it which requests belong to
   * one client.
   */
  reuse?: "shared" | "none";
  /** Connections per key (default 4): the most overlapping requests served without waiting. */
  maxConnectionsPerKey?: number;
  /** Connections in total (default 8). */
  maxConnections?: number;
  /**
   * Close an idle connection this long before the node would (default
   * 20 000 ms, and at most a quarter of the node's `idle_timeout_s`, so a
   * node with a short timeout still gets its connections reused).
   */
  idleMarginMs?: number;
  /** Close a connection idle this long (ms). Always clamped below the node's `idle_timeout_s`. */
  maxIdleMs?: number;
  /** Close a connection after this many requests (default: the offer's `h2.max_requests`). */
  maxRequestsPerConnection?: number;
  /** How long a request waits for a connection when the limits are reached (default 120 000 ms). */
  acquireTimeoutMs?: number;
  /** Info-level log sink (never receives secrets). Default: console.info. */
  log?: (message: string) => void;
  /** One call per settled request: where it ran and what it cost (measurements). */
  onRequest?: (stats: ConfidentialRequestStats) => void;
}

export interface PrewarmOptions {
  /** Default true (an options object opts in). */
  enabled?: boolean;
  /** A key with no request for this long is idle: no arms, armed spares closed (default 10 min). */
  activityWindowMs?: number;
  /** Armed spares in total across keys (default 4). */
  maxTotal?: number;
  /** Retire an armed spare older than this (from its setup; default 480 s, at least 60 s). */
  maxAgeMs?: number;
  /** After a failed arm, or a spare that died unused: wait this long, doubling up to `backoffMaxMs`. */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /**
   * Arm only for nodes whose connection deposit (msat; what a spare that is
   * never used costs) is at most this. Default 5000; 0 never arms a node
   * that takes a deposit.
   */
  maxDepositMsat?: number;
  /** Info-level log sink (never receives secrets). Default: console.info. */
  log?: (message: string) => void;
}

export interface ConfidentialRequestStats {
  baseUrl: string;
  sid: string;
  /** The connection's framing. */
  http: ConfidentialFraming;
  /** The request's number on its connection. */
  n: number;
  /** `images` for an image request (absent: chat). */
  kind?: "images";
  /** What the request found: an open connection, an armed one, or nothing. */
  warm: "open" | "armed" | "cold";
  /** True when the connection was open before the request arrived. */
  reused: boolean;
  status: number;
  /** From the request's arrival to the first response byte, and to settlement (ms). */
  ttftMs?: number;
  totalMs: number;
  /** Arming and opening the connection, when this request did (ms). */
  connectMs?: number;
  /** Bytes client→node and node→client spent on the request (2PC, proofs, relay, control), arming excluded. */
  bytesSent: number;
  bytesRecv: number;
  /** The bytes of arming the connection (2PC preprocessing, key share, proof channel), unless it was open. */
  armBytesSent?: number;
  armBytesRecv?: number;
  /** The connection deposit this request's receipt returned (the connection's first settled request), msat. */
  depositReleasedMsat?: number;
}

export const HTTP2_DEFAULTS = {
  reuse: "shared" as const,
  maxConnectionsPerKey: 4,
  maxConnections: 8,
  idleMarginMs: 20_000,
  acquireTimeoutMs: 120_000,
};

export const PREWARM_DEFAULTS = {
  enabled: true,
  activityWindowMs: 10 * 60_000,
  maxTotal: 4,
  maxAgeMs: 480_000,
  backoffBaseMs: 30_000,
  backoffMaxMs: 10 * 60_000,
  maxDepositMsat: 5000,
  tickMs: 15_000,
};

/** The shortest `maxAgeMs` the pool accepts (each retired spare costs its 2PC traffic and the deposit). */
export const PREWARM_MIN_MAX_AGE_MS = 60_000;
/** How long the pool arms no spare for a node that closed an unused spare of ours for a newer setup (§8.4). */
export const NODE_FULL_MS = 10 * 60_000;
/** How long a node's framing "2" stays marked bad after a failed open (§2.3). */
export const FRAMING_BAD_MS = 10 * 60_000;
/** Retire a connection this long before the offer's `h2.max_lifetime_s`. */
const LIFETIME_MARGIN_MS = 120_000;

/** What decides which requests may share a connection (§9.1). */
export interface PoolKeyInfo {
  baseUrl: string;
  bearer: string;
  /** A caller-chosen partition (requests with different scopes never share). */
  scope?: string;
}

/** The pool key: never the credential itself, only a hash of it. */
export function poolKey(info: PoolKeyInfo): string {
  const h = createHash("sha256");
  for (const part of [info.baseUrl.replace(/\/$/, ""), info.bearer, info.scope ?? ""]) {
    h.update(part);
    h.update("\0");
  }
  return h.digest("hex").slice(0, 32);
}

/**
 * How long the pool keeps an idle connection (ms): below the node's idle
 * timeout (which the node counts from its last settlement or from
 * `head_written`) by the idle margin, and never longer than `maxIdleMs`.
 */
export function poolIdleMs(nodeIdleMs: number, options: Pick<Http2Options, "idleMarginMs" | "maxIdleMs"> = {}): number {
  const margin = Math.min(options.idleMarginMs ?? HTTP2_DEFAULTS.idleMarginMs, nodeIdleMs / 4);
  return Math.min(Math.max(nodeIdleMs - margin, 1000), options.maxIdleMs ?? Infinity);
}

type ConnLike = Pick<
  ConfidentialConnection,
  | "connect"
  | "arm"
  | "close"
  | "idle"
  | "armed"
  | "usable"
  | "requests"
  | "settled"
  | "tCreated"
  | "tOpen"
  | "tLastSettled"
  | "ended"
  | "sid"
  | "framing"
  | "maxRequests"
  | "nodeIdleMs"
  | "h2"
  | "depositMsat"
  | "failureReason"
  | "evictedUnused"
>;

interface Entry<C extends ConnLike> {
  key: string;
  node: string;
  conn: C;
  /** `arming`/`armed`: a spare nobody claimed yet. */
  state: "arming" | "armed" | "connecting" | "busy" | "idle";
  timer?: ReturnType<typeof setTimeout>;
  /** `idle`: when the pool gives the connection up (ms since the epoch); the timer does it if it runs in time. */
  closeAt?: number;
  /** Its caller left while it opened: the pool finishes the open and keeps or forgets it. */
  adopted?: boolean;
}

/** What the pool knows of a key's traffic. */
interface KeyState {
  node: string;
  lastRequest: number;
  /** Requests of the key that settled (a key is armed only after one). */
  settled: number;
  inFlight: number;
  backoffUntil: number;
  failures: number;
  /** How to open a spare for the key (from its latest request). */
  open?: (framing: ConfidentialFraming) => ConnLike;
  /** Requests of the key so far, and that count when its latest spare was armed. */
  requests: number;
  /** A key is armed again only after a request since (an unused spare costs its deposit). */
  armedAt?: number;
  framing?: ConfidentialFraming;
  depositMsat: number;
  /** The largest deposit a spare of this key may hold (its latest caller's `prewarm.maxDepositMsat`). */
  maxDepositMsat?: number;
  /**
   * When a framing-"2" request of the key last found every open connection
   * of the key in use (it took a spare, opened another connection or
   * waited): the key's requests overlap. Only then is a framing-"2" spare
   * worth its deposit; a spare that ages out unused clears it.
   */
  burstAt?: number;
}

export interface PoolLease<C extends ConnLike> {
  conn: C;
  /** True when the connection was open before this request. */
  reused: boolean;
  /** What the request found. */
  warm: "open" | "armed" | "cold";
  /** The request is over: the connection goes back to the pool, or is closed. `settled`: it settled a request. */
  release(settled?: boolean): void;
}

export class ConnectionPool<C extends ConnLike = ConfidentialConnection> {
  private entries: Entry<C>[] = [];
  private waiters: (() => void)[] = [];
  private keys = new Map<string, KeyState>();
  private bad = new Map<string, number>();
  /** Nodes that closed an unused spare for a newer setup (they were full): no spares until then. */
  private full = new Map<string, number>();
  private http2: Http2Options;
  private prewarm: PrewarmOptions | undefined;
  private tick?: ReturnType<typeof setInterval>;
  /** Deposits of spares retired unused (msat), for the log and tests. */
  unusedDepositMsats = 0;
  /** `drain()` was called: nothing is armed or kept any more. */
  private draining = false;
  /** The `drain()` calls that wait for the pool to be empty. */
  private drainWaiters: (() => void)[] = [];

  constructor(http2: Http2Options = {}, prewarm?: PrewarmOptions) {
    this.http2 = http2;
    this.prewarm = prewarm;
  }

  configure(http2: Http2Options = {}, prewarm?: PrewarmOptions): void {
    this.http2 = http2;
    this.prewarm = prewarm;
    // Spares already hold their deposits (closing one charges it): with
    // pre-warming off none is armed any more, and those left age out or are
    // claimed. The pool is shared, so one caller's options must not close
    // another caller's spares.
    // Reuse turned off: no connection kept under the old policy is handed out again.
    if (http2.reuse === "none") {
      for (const e of [...this.entries]) if (e.state === "idle") this.retire(e, "reuse is off");
    }
  }

  private get prewarmOn(): boolean {
    return this.prewarm !== undefined && this.prewarm.enabled !== false;
  }

  private log(message: string): void {
    (this.http2.log ?? this.prewarm?.log ?? console.info)(`[confidential pool] ${message}`);
  }

  private opt<K extends keyof typeof HTTP2_DEFAULTS>(k: K): (typeof HTTP2_DEFAULTS)[K] {
    return (this.http2[k] ?? HTTP2_DEFAULTS[k]) as (typeof HTTP2_DEFAULTS)[K];
  }

  private pre<K extends keyof typeof PREWARM_DEFAULTS>(k: K): (typeof PREWARM_DEFAULTS)[K] {
    const v = (this.prewarm as Record<string, unknown> | undefined)?.[k];
    const d = PREWARM_DEFAULTS[k];
    if (typeof d === "number" && !(typeof v === "number" && Number.isFinite(v) && v >= 0)) return d;
    if (k === "maxAgeMs") return Math.max(v as number, PREWARM_MIN_MAX_AGE_MS) as (typeof PREWARM_DEFAULTS)[K];
    return (v ?? d) as (typeof PREWARM_DEFAULTS)[K];
  }

  private wake(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }

  private remove(entry: Entry<C>): void {
    if (entry.timer) clearTimeout(entry.timer);
    const i = this.entries.indexOf(entry);
    if (i >= 0) this.entries.splice(i, 1);
    if (this.entries.length === 0) for (const w of this.drainWaiters.splice(0)) w();
    this.wake();
  }

  private retire(entry: Entry<C>, why: string): void {
    this.log(`closing sid=${entry.conn.sid.slice(0, 8)} after ${entry.conn.requests} request(s): ${why}`);
    this.remove(entry);
    entry.conn.close(why);
  }

  private isSpare(e: Entry<C>): boolean {
    return e.state === "arming" || e.state === "armed";
  }

  // --- bad marks (§2.3) -------------------------------------------------------------

  /** Framing "2" failed to open on `baseUrl`: use "1.1" there for 10 minutes. */
  markBad(baseUrl: string, why: string): void {
    const node = baseUrl.replace(/\/$/, "");
    this.bad.set(node, Date.now() + FRAMING_BAD_MS);
    this.log(`framing "2" marked bad for ${node} for ${FRAMING_BAD_MS / 60_000} min: ${why}`);
    for (const e of [...this.entries]) {
      if (e.node === node && e.conn.framing === "2" && this.isSpare(e)) this.retire(e, 'framing "2" is marked bad');
    }
  }

  isBad(baseUrl: string): boolean {
    const node = baseUrl.replace(/\/$/, "");
    const until = this.bad.get(node);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.bad.delete(node);
    return false;
  }

  // --- acquiring --------------------------------------------------------------------

  /**
   * A connection for one request of `key` with `framing`: an idle open one
   * (framing "2"), else an armed spare, else a new one (`open` builds it;
   * this connects it), else, at the limits, the next that becomes free.
   * Rejects if the connection cannot be opened.
   *
   * `reuse` is this request's policy (default: the pool's when the call
   * starts). It holds for the whole acquisition and the lease, whatever
   * `configure` sets meanwhile: a `none` request never takes a connection
   * that served another request, and its connection is closed after it.
   */
  async acquire(
    key: string,
    framing: ConfidentialFraming,
    open: (framing: ConfidentialFraming) => C,
    signal?: AbortSignal,
    reuse: "shared" | "none" = this.http2.reuse ?? HTTP2_DEFAULTS.reuse,
  ): Promise<PoolLease<C>> {
    const deadline = Date.now() + this.opt("acquireTimeoutMs");
    let first = true;
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError");
      // Dead connections first (one may have ended without our noticing yet,
      // or stopped being reusable, as after a GOAWAY): closed, not only
      // forgotten, so that nothing of theirs outlives the pool's hold on them.
      for (const e of [...this.entries]) {
        if (e.state === "armed" && !e.conn.armed) {
          this.noteFull(e);
          this.log(`armed sid=${e.conn.sid.slice(0, 8)} is no longer usable`);
          this.unusedDepositMsats += e.conn.depositMsat;
          this.backoff(e.key);
          this.retireQuietly(e);
        } else if (e.state === "idle" && !e.conn.idle) this.retireQuietly(e);
        // Timers do not run while the machine sleeps: a connection past its
        // time is most likely dead at the node, and a request on it would only
        // find out after a long wait.
        else if (e.state === "idle" && e.closeAt !== undefined && Date.now() >= e.closeAt) this.retire(e, "idle");
        // The same for a spare the housekeeping should have retired long ago.
        else if (e.state === "armed" && Date.now() - e.conn.tCreated > this.pre("maxAgeMs") + 2 * this.pre("tickMs")) {
          this.retireSpare(e, "max age");
        }
      }
      const mineOf = (e: Entry<C>) => e.key === key && e.conn.framing === framing;
      // `reuse: none` is enforced here too, not only when a request ends: an
      // open connection that served a request is never taken by another.
      if (framing === "2" && reuse !== "none") {
        const idle = this.entries.find((e) => mineOf(e) && e.state === "idle");
        if (idle) {
          if (idle.timer) clearTimeout(idle.timer);
          idle.timer = undefined;
          idle.state = "busy";
          return this.lease(idle, "open", reuse);
        }
        // No idle connection, and another request holds one of the key's:
        // real concurrent demand (noted once per request, not per wait).
        if (first && this.entries.some((e) => mineOf(e) && !this.isSpare(e))) {
          const k = this.keys.get(key);
          if (k) k.burstAt = Date.now();
        }
      }
      first = false;
      // An armed spare, or one whose arm is still running (the wait is shorter than a cold open).
      const spare =
        this.entries.find((e) => mineOf(e) && e.state === "armed") ??
        this.entries.find((e) => mineOf(e) && e.state === "arming");
      if (spare) {
        const wasArmed = spare.state === "armed";
        spare.state = "connecting";
        try {
          await this.connectOrAbort(spare, signal, reuse);
        } catch (error) {
          if (spare.adopted) throw error;
          this.remove(spare);
          if (signal?.aborted) throw signal.reason ?? error;
          this.log(`armed sid=${spare.conn.sid.slice(0, 8)} failed when claimed (${errorText(error)})`);
          this.backoff(key);
          // A framing-"2" open that failed is the caller's to judge (fallback,
          // §2.3); a "1.1" spare only failed to arm: open one for the request.
          if (framing === "2") throw error;
          continue;
        }
        spare.state = "busy";
        return this.lease(spare, wasArmed ? "armed" : "cold", reuse);
      }
      let mine = this.entries.filter((e) => e.key === key && !this.isSpare(e)).length;
      if (reuse === "none" && mine >= this.opt("maxConnectionsPerKey")) {
        // A kept connection of the key is of no use to this request: it makes room.
        const kept = this.entries
          .filter((e) => e.key === key && e.state === "idle")
          .sort((a, b) => a.conn.tLastSettled - b.conn.tLastSettled)[0];
        if (kept) {
          this.retire(kept, "making room for a request that does not reuse connections");
          mine--;
        }
      }
      if (mine >= this.opt("maxConnectionsPerKey")) {
        // An idle connection of the key's other framing (e.g. "2" after a bad
        // mark) cannot serve this request: it must not hold the key's slot.
        const other = this.entries.find((e) => e.key === key && e.state === "idle" && e.conn.framing !== framing);
        if (other) {
          this.retire(other, `making room for a framing-"${framing}" request`);
          continue;
        }
      }
      if (mine < this.opt("maxConnectionsPerKey")) {
        if (this.entries.length >= this.opt("maxConnections")) {
          // Make room: the idle connection that waited longest (one that
          // settled a request first: closing it costs nothing), else a spare
          // of another key (closing it charges its deposit).
          const idle = this.entries
            .filter((e) => e.state === "idle")
            .sort((a, b) => Number(b.conn.settled > 0) - Number(a.conn.settled > 0) || a.conn.tLastSettled - b.conn.tLastSettled)[0];
          const spare = idle ? undefined : this.entries.find((e) => e.state === "armed" && e.key !== key);
          if (idle) this.retire(idle, "making room for another key");
          else if (spare) this.retireSpare(spare, "making room for another key");
        }
        if (this.entries.length < this.opt("maxConnections")) {
          // The key's node (from `noteRequest`): a connection opened here can
          // become a spare (`park`), and the node-full rule needs its node.
          const entry: Entry<C> = { key, node: this.keys.get(key)?.node ?? "", conn: open(framing), state: "connecting" };
          this.track(entry);
          try {
            await this.connectOrAbort(entry, signal, reuse);
          } catch (error) {
            if (!entry.adopted) this.remove(entry);
            throw error;
          }
          entry.state = "busy";
          return this.lease(entry, "cold", reuse);
        }
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new PoolBusyError("timeout waiting for a free confidential connection");
      await new Promise<void>((res) => {
        const t = setTimeout(res, Math.min(left, 1000));
        this.waiters.push(() => {
          clearTimeout(t);
          res();
        });
      });
    }
  }

  /**
   * `entry.conn.connect()`, or the caller's abort, whichever comes first. An
   * aborted caller leaves the connection to finish opening on its own: it is
   * then parked like any connection whose request is over (closing it would
   * charge its deposit), or forgotten if it fails. Its slot is never held by
   * a caller that left.
   */
  private connectOrAbort(entry: Entry<C>, signal: AbortSignal | undefined, reuse: "shared" | "none"): Promise<void> {
    const connecting = entry.conn.connect();
    if (!signal) return connecting;
    if (signal.aborted) {
      this.adopt(entry, connecting, reuse);
      return Promise.reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    }
    return new Promise<void>((res, rej) => {
      const onAbort = () => {
        this.adopt(entry, connecting, reuse);
        rej(signal.reason ?? new DOMException("aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      connecting.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          res();
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          rej(error);
        },
      );
    });
  }

  /** A connection whose caller left while it opened: parked once it opens, removed if it fails. */
  private adopt(entry: Entry<C>, connecting: Promise<void>, reuse: "shared" | "none"): void {
    entry.adopted = true;
    connecting.then(
      () => {
        if (!this.entries.includes(entry) || entry.state !== "connecting") return;
        this.park(entry, reuse);
        this.replenish();
      },
      () => this.remove(entry),
    );
  }

  private track(entry: Entry<C>): void {
    this.entries.push(entry);
    void entry.conn.ended.then((e) => {
      if (!this.entries.includes(entry)) return;
      if (entry.state === "idle") this.log(`sid=${entry.conn.sid.slice(0, 8)} ended while idle: ${e.message}`);
      if (entry.state === "armed" || entry.state === "arming") this.noteFull(entry);
      if (entry.state === "armed") {
        // A spare that died unused: its deposit may be gone; do not arm again at once.
        this.log(`armed sid=${entry.conn.sid.slice(0, 8)} ended unused: ${e.message}`);
        this.unusedDepositMsats += entry.conn.depositMsat;
        this.backoff(entry.key);
      }
      this.remove(entry);
    });
  }

  private lease(entry: Entry<C>, warm: "open" | "armed" | "cold", reuse: "shared" | "none"): PoolLease<C> {
    let released = false;
    // A connection just became busy: a spare may be due (off the request's path).
    queueMicrotask(() => this.replenish());
    return {
      conn: entry.conn,
      reused: warm === "open",
      warm,
      release: (settled = false) => {
        if (released) return;
        released = true;
        this.release(entry, settled, reuse);
      },
    };
  }

  private release(entry: Entry<C>, settled: boolean, reuse: "shared" | "none"): void {
    const k = this.keys.get(entry.key);
    if (k && settled) {
      k.settled++;
      k.failures = 0;
    }
    if (this.entries.includes(entry)) this.park(entry, reuse);
    this.replenish();
  }

  /** A connection whose request is over: idle again, an armed spare again, or closed (`reuse`: the lease's policy). */
  private park(entry: Entry<C>, reuse: "shared" | "none"): void {
    const conn = entry.conn;
    const now = Date.now();
    if (!conn.idle) return this.retireQuietly(entry);
    if (this.draining) return conn.armed ? this.retireSpare(entry, "the pool is draining") : this.retire(entry, "the pool is draining");
    if (conn.armed) {
      // Its request was refused before the handshake: still armed, still a
      // spare. Kept even with pre-warming off: closing it now charges its
      // deposit (only refused requests, §12.10 row 12), and the retry after a
      // top-up can still use it. Unclaimed, it ages out like any spare.
      entry.state = "armed";
      this.startTick();
      this.wake();
      return;
    }
    if (reuse === "none") return this.retire(entry, "reuse is off");
    const maxRequests = Math.min(this.http2.maxRequestsPerConnection ?? Infinity, conn.maxRequests);
    if (conn.requests >= maxRequests) return this.retire(entry, "request limit reached");
    const lifetimeMs = (conn.h2?.max_lifetime_s ?? 3600) * 1000;
    const lifetimeLeft = conn.tOpen + lifetimeMs - Math.min(LIFETIME_MARGIN_MS, lifetimeMs / 4) - now;
    if (lifetimeLeft <= 0) return this.retire(entry, "connection lifetime reached");
    const idleFor = Math.min(poolIdleMs(conn.nodeIdleMs, this.http2), lifetimeLeft);
    const closeAt = conn.tLastSettled + idleFor;
    if (closeAt <= now) return this.retire(entry, "idle");
    entry.state = "idle";
    entry.closeAt = closeAt;
    entry.timer = setTimeout(() => {
      if (entry.state === "idle") this.retire(entry, "idle");
    }, closeAt - now);
    (entry.timer as { unref?: () => void }).unref?.();
    this.wake();
  }

  /** A connection that already ended (an error, a non-2xx, GOAWAY, its one request): just forget it. */
  private retireQuietly(entry: Entry<C>): void {
    this.remove(entry);
    entry.conn.close("not reusable");
  }

  // --- pre-warm (§9.2) -----------------------------------------------------------------

  /**
   * A request of `key` arrived: remember the traffic and how to open a spare
   * for it. `prewarmable`: the credential is stable (never a one-off token)
   * and this request's caller asked for pre-warming (the pool is shared: the
   * pool-wide options are the latest caller's, and a spare costs its key's
   * credential a deposit).
   */
  noteRequest(
    key: string,
    info: { baseUrl: string; framing: ConfidentialFraming; depositMsat: number; prewarmable: boolean; maxDepositMsat?: number },
    open: (framing: ConfidentialFraming) => C,
  ): { done(): void } {
    let k = this.keys.get(key);
    if (!k) {
      k = { node: info.baseUrl.replace(/\/$/, ""), lastRequest: 0, settled: 0, inFlight: 0, backoffUntil: 0, failures: 0, depositMsat: 0, requests: 0 };
      this.keys.set(key, k);
    }
    k.lastRequest = Date.now();
    k.requests++;
    k.inFlight++;
    k.depositMsat = info.depositMsat;
    k.maxDepositMsat = info.maxDepositMsat;
    k.framing = info.framing;
    k.open = info.prewarmable ? open : undefined;
    let over = false;
    const state = k;
    return {
      done: () => {
        if (over) return;
        over = true;
        state.inFlight--;
        state.lastRequest = Date.now();
        // A key the pool will never pre-warm (a one-off bearer, or pre-warming
        // off) is forgotten once nothing of it is in flight or armed: its
        // state (and its opener) would otherwise stay for the process's life.
        if (
          state.inFlight === 0 &&
          (!state.open || !this.prewarmOn) &&
          this.keys.get(key) === state &&
          !this.entries.some((e) => e.key === key && this.isSpare(e))
        ) {
          this.keys.delete(key);
        }
        // A key kept for pre-warming is forgotten by the housekeeping once
        // it goes quiet, also when it never had a spare.
        if (this.keys.get(key) === state) this.startTick();
        this.replenish();
      },
    };
  }

  /**
   * The node closed this unused connection for a newer setup (§8.4): it is
   * full, and every spare armed for it now could cost a deposit the same way.
   */
  private noteFull(entry: Entry<C>): void {
    if (entry.conn.evictedUnused !== true) return;
    this.full.set(entry.node, Date.now() + NODE_FULL_MS);
    const dep = (entry.conn as { deposit?: { outcome?: string } }).deposit;
    this.log(
      `node closed unused sid=${entry.conn.sid.slice(0, 8)} for a newer setup (it is full; its deposit of ` +
        `${entry.conn.depositMsat} msat: ${dep?.outcome ?? "unknown"}): no spares for it for ${NODE_FULL_MS / 60_000} min`,
    );
  }

  /** The node closed an unused spare of ours for a newer setup less than `NODE_FULL_MS` ago. */
  isFull(node: string): boolean {
    const until = this.full.get(node.replace(/\/$/, ""));
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.full.delete(node.replace(/\/$/, ""));
    return false;
  }

  private backoff(key: string): void {
    const k = this.keys.get(key);
    if (!k) return;
    k.failures++;
    k.backoffUntil =
      Date.now() + Math.min(this.pre("backoffBaseMs") * 2 ** (k.failures - 1), this.pre("backoffMaxMs"));
  }

  private active(k: KeyState, now: number): boolean {
    return k.inFlight > 0 || now - k.lastRequest < this.pre("activityWindowMs");
  }

  /** Arm a spare where the rules ask for one (one arm at a time: preprocessing is bandwidth-heavy). */
  private replenish(): void {
    if (!this.prewarmOn || this.draining) return;
    const now = Date.now();
    // Not while a cold request is in its own preprocessing, nor beside another arm.
    if (this.entries.some((e) => e.state === "arming" || e.state === "connecting")) return;
    if (this.entries.filter((e) => this.isSpare(e)).length >= this.pre("maxTotal")) return;
    const wanted = [...this.keys.entries()]
      .filter(([key, k]) => this.wantsSpare(key, k, now))
      .sort(([, a], [, b]) => b.lastRequest - a.lastRequest)[0];
    if (!wanted) return;
    const [key, k] = wanted;
    const framing = k.framing!;
    if (this.entries.length >= this.opt("maxConnections")) return;
    let conn: C;
    try {
      conn = k.open!(framing) as C;
    } catch (error) {
      // The deposit exceeds the maximum, the transport is not encrypted: nothing to arm.
      this.backoff(key);
      this.log(`not pre-warming key=${key.slice(0, 8)}: ${errorText(error)}`);
      return;
    }
    const entry: Entry<C> = { key, node: k.node, conn, state: "arming" };
    k.armedAt = k.requests;
    this.track(entry);
    this.startTick();
    const t0 = Date.now();
    void conn.arm(true).then(
      () => {
        if (entry.state === "arming") {
          entry.state = "armed";
          this.log(`armed sid=${conn.sid.slice(0, 8)} http=${framing} key=${key.slice(0, 8)} in ${Date.now() - t0} ms`);
        }
        this.wake();
        this.replenish();
      },
      (error) => {
        // Claimed meanwhile: the claimer sees the failure itself.
        if (entry.state === "arming") {
          this.noteFull(entry);
          this.remove(entry);
          // Never armed: the backoff decides when to try again, not a new request.
          if (k.armedAt === k.requests) k.armedAt = undefined;
          // Too little balance for the deposit is not a failure of the node: retry later, no escalation.
          if (error instanceof ConnectionDepositError) {
            k.backoffUntil = Date.now() + this.pre("backoffBaseMs");
          } else this.backoff(key);
          this.log(`arming for key=${key.slice(0, 8)} failed: ${errorText(error)}`);
        }
      },
    );
  }

  private wantsSpare(key: string, k: KeyState, now: number): boolean {
    if (!k.open || !k.framing || k.settled < 1 || !this.active(k, now) || now < k.backoffUntil) return false;
    // The key's own caller's bound (the pool-wide options are the latest caller's).
    const maxDeposit = Number.isFinite(k.maxDepositMsat) && k.maxDepositMsat! >= 0 ? k.maxDepositMsat! : this.pre("maxDepositMsat");
    if (k.depositMsat > maxDeposit) return false;
    if (k.framing === "2" && this.isBad(k.node)) return false;
    if (this.isFull(k.node)) return false;
    // A spare that aged out or died unused is not replaced until the key has
    // a request again: each replacement that is never used costs a deposit.
    if (k.armedAt === k.requests) return false;
    const mine = this.entries.filter((e) => e.key === key && e.conn.framing === k.framing);
    if (mine.some((e) => this.isSpare(e))) return false;
    if (k.framing === "2") {
      if (this.http2.reuse === "none") return true;
      // Only while every open connection of the key is busy (a burst would wait for a 2PC).
      if (mine.length === 0 || mine.some((e) => e.state === "idle")) return false;
      // ... and only for a key whose requests do overlap: a client that sends
      // one request at a time has its open connection busy during each of
      // them and never needs a second one.
      if (k.burstAt === undefined || now - k.burstAt >= this.pre("activityWindowMs")) return false;
      if (mine.filter((e) => !this.isSpare(e)).length >= this.opt("maxConnectionsPerKey")) return false;
    }
    return true;
  }

  private startTick(): void {
    if (this.tick) return;
    this.tick = setInterval(() => this.housekeeping(), this.pre("tickMs"));
    (this.tick as { unref?: () => void }).unref?.();
  }

  /** Retire spares that are too old or whose key went quiet; forget quiet keys. */
  private housekeeping(): void {
    const now = Date.now();
    for (const e of [...this.entries]) {
      if (e.state !== "armed") continue;
      const k = this.keys.get(e.key);
      const old = now - e.conn.tCreated > this.pre("maxAgeMs");
      const quiet = !k || !this.active(k, now);
      // A framing-"2" spare is for a burst: once a connection of its key is idle it is not needed.
      if (old || quiet) {
        // The burst it was armed for did not come back: no other until the key's requests overlap again.
        if (k && e.conn.framing === "2") k.burstAt = undefined;
        this.retireSpare(e, old ? "max age" : "its key has no traffic");
      }
    }
    for (const [key, k] of this.keys) {
      if (!this.active(k, now) && !this.entries.some((e) => e.key === key)) this.keys.delete(key);
    }
    if (!this.entries.some((e) => this.isSpare(e)) && this.keys.size === 0) {
      if (this.tick) clearInterval(this.tick);
      this.tick = undefined;
    }
    this.replenish();
  }

  private retireSpare(entry: Entry<C>, why: string): void {
    this.unusedDepositMsats += entry.conn.depositMsat;
    this.log(
      `retiring armed sid=${entry.conn.sid.slice(0, 8)} unused (${why}); its deposit of ${entry.conn.depositMsat} msat is charged ` +
        `(${this.unusedDepositMsats} msat for unused spares so far)`,
    );
    this.remove(entry);
    entry.conn.close(`armed and unused: ${why}`);
  }

  /**
   * The process is shutting down but lets its requests finish: close every
   * connection no request is on (idle ones, which costs nothing once they
   * settled a request, and spares, whose deposits are charged now rather
   * than when they would age out), arm nothing more, and close each
   * remaining connection when its request ends. `close()` ends the rest.
   *
   * Resolves once the pool holds no connection. That covers a request whose
   * caller left after its body was released: it settles on its own, and its
   * connection stays busy until then. Each call waits anew: a request admitted
   * before the stop may open a connection after an earlier call resolved.
   */
  drain(): Promise<void> {
    this.draining = true;
    for (const e of [...this.entries]) {
      if (e.state === "idle") this.retire(e, "the pool is draining");
      else if (e.state === "armed") this.retireSpare(e, "the pool is draining");
      else if (e.state === "arming") this.retire(e, "the pool is draining");
    }
    // Requests waiting for a connection look again (one may have left room).
    for (const w of this.waiters.splice(0)) w();
    if (this.entries.length === 0) return Promise.resolve();
    return new Promise<void>((r) => this.drainWaiters.push(r));
  }

  /** Close every connection. */
  close(): void {
    if (this.tick) clearInterval(this.tick);
    this.tick = undefined;
    for (const e of [...this.entries]) {
      this.remove(e);
      e.conn.close("pool closed");
    }
    this.keys.clear();
  }

  /** Pool state, for status pages and tests (no credentials). */
  snapshot(): { key: string; sid: string; http: ConfidentialFraming; state: string; requests: number; openMs: number }[] {
    const now = Date.now();
    return this.entries.map((e) => ({
      key: e.key.slice(0, 8),
      sid: e.conn.sid.slice(0, 8),
      http: e.conn.framing,
      state: e.state,
      requests: e.conn.requests,
      openMs: e.conn.tOpen ? now - e.conn.tOpen : 0,
    }));
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
