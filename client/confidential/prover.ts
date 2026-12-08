/**
 * `cu-prover` backend: spawn the Rust prover binary and bridge its stdio to a
 * ZK websocket (the node's `/v1/confidential/zk` proxy or the sidecar's `/zk`).
 *
 * Same shape as the TLSN native verifier backend
 * (`client/tlsn/backends/native.ts`): binary resolved from an env var, else a
 * repo-relative path, else PATH lookup. Ported from the prototype
 * `crypto/client/src/zkbridge.ts`, with an injectable spawn for tests.
 */

import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, join } from "node:path";
import { ProverError, ProverMissingError } from "./errors";

export const CU_PROVER_ENV_VARS = ["CU_PROVER_BIN", "CU_PROVER"] as const;

/**
 * Most bytes written to a helper process's stdin and not yet flushed. The
 * node's websocket feeds that stdin; past this the process is not keeping up
 * (or the node floods it) and the session fails instead of buffering on.
 */
export const MAX_UNFLUSHED_STDIN = 32 << 20;

/**
 * The environment of a helper process (`cu-prover`, `cu-2pc`): `PATH`,
 * `HOME`, `TMPDIR` and the variables starting with `CU_` or `RUST_`. Nothing
 * else of the host's environment (credentials, tokens, keys) reaches it.
 */
export function helperEnv(env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k === "PATH" || k === "HOME" || k === "TMPDIR" || k.startsWith("CU_") || k.startsWith("RUST_")) out[k] = v;
  }
  return out;
}

/** The part of a child's stdin the budget writes to. */
interface StdinLike {
  write(chunk: Uint8Array, cb: (error?: Error | null) => void): unknown;
}

/**
 * Counts the bytes written to a child's stdin until their write callback
 * runs. (Not `writableLength`: Bun reports 0 there.)
 */
export class StdinBudget {
  private unflushed = 0;

  constructor(readonly limit: number = MAX_UNFLUSHED_STDIN) {}

  /** Bytes written and not yet flushed. */
  get pending(): number {
    return this.unflushed;
  }

  /**
   * Write `bytes`, or return false (writing nothing) when they would exceed
   * the budget. With `wipe`, `bytes` (the caller's own buffer) is zeroed once
   * the write is done.
   */
  write(stdin: StdinLike, bytes: Uint8Array, wipe = false): boolean {
    if (this.unflushed + bytes.length > this.limit) return false;
    this.unflushed += bytes.length;
    stdin.write(bytes, () => {
      this.unflushed -= bytes.length;
      if (wipe) bytes.fill(0);
    });
    return true;
  }
}

export interface ProverBackendOptions {
  /** Explicit path to the cu-prover binary. Highest precedence. */
  binaryPath?: string;
  /** Per-proof timeout in ms (default 60s). */
  timeoutMs?: number;
  /** Injectable spawn (tests). */
  spawnImpl?: typeof nodeSpawn;
}

export interface ZkJob {
  proof: string;
  role: "prover" | "verifier";
  params: unknown;
  witness?: unknown;
}

/** Resolve the prover binary from env / repo-relative path / PATH. */
export function resolveProverPath(explicit?: string): string {
  if (explicit) return explicit;
  if (typeof process !== "undefined" && process.env) {
    for (const key of CU_PROVER_ENV_VARS) {
      const v = process.env[key];
      if (v) return v;
    }
  }
  // Repo-relative build for development inside the monorepo, when it exists
  // (Bun always sets `import.meta.dir`: without the check PATH is never tried).
  const dir = (import.meta as { dir?: string }).dir;
  if (dir) {
    const local = `${dir}/../../../../crypto/zkbench/target/release/cu-prover`;
    if (isExecutable(local)) return local;
  }
  return "cu-prover"; // PATH lookup
}

/** True if `binary` (a path, or a bare name looked up on PATH) can be executed. */
export function isExecutable(binary: string): boolean {
  const ok = (p: string) => {
    try {
      accessSync(p, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (binary.includes("/") || binary.includes("\\")) return ok(binary);
  const dirs = (typeof process !== "undefined" ? process.env.PATH ?? "" : "").split(delimiter);
  return dirs.some((d) => d !== "" && ok(join(d, binary)));
}

export class CuProverBackend {
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly spawnImpl: typeof nodeSpawn;

  constructor(options: ProverBackendOptions = {}) {
    this.binary = resolveProverPath(options.binaryPath);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.spawnImpl = options.spawnImpl ?? nodeSpawn;
  }

  get path(): string {
    return this.binary;
  }

  /**
   * Run one proof end-to-end: spawn cu-prover, hand it the job (params and
   * witness) as a length-prefixed frame on its stdin — the witness never
   * touches the disk — then pipe its stdout to the ZK websocket and the
   * websocket's bytes back to its stdin. Resolves only when the prover has
   * fully drained and exited 0.
   */
  async run(zkUrl: string, job: ZkJob, timeoutMs = this.timeoutMs): Promise<void> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnImpl(this.binary, ["--job-stdin", "--role", job.role], {
        stdio: ["pipe", "pipe", "inherit"],
        env: helperEnv(),
      }) as unknown as ChildProcessWithoutNullStreams;
    } catch (error) {
      throw new ProverMissingError(
        `could not spawn cu-prover at ${this.binary}`,
        error instanceof Error ? error.message : String(error),
      );
    }
    // Before anything is written: an EPIPE after cu-prover exited early is an
    // 'error' event on its stdin, and a missing binary an 'error' event on
    // the child. Without a listener either is an uncaught exception in the
    // host process. The stdin error needs no action (the exit code fails the
    // proof); the child error fails the proof.
    child.stdin.on("error", () => {});
    let earlyChildError: Error | undefined;
    let failChild = (err: Error): void => {
      earlyChildError = err;
    };
    child.on("error", (err: Error) => failChild(err));
    // 'close' (not 'exit') so all stdout is delivered before resolving;
    // resolving on 'exit' can drop the prover's final flush and stall the
    // peer's verifier (PROGRESS-CONFIDENTIAL Deviation 5). Listened for from
    // the start: a cu-prover that exits before the proof socket opens fails
    // the proof at once, not at the timeout.
    let closedWith: number | null | undefined;
    let onChildClose = (code: number | null): void => {
      closedWith = code;
    };
    child.on("close", (code: number | null) => onChildClose(code));
    const jobBytes = Buffer.from(
      JSON.stringify({ proof: job.proof, params: job.params, witness: job.witness ?? null }),
    );
    const lenPrefix = Buffer.alloc(4);
    lenPrefix.writeUInt32BE(jobBytes.length);
    // The job holds the witness: its buffer is zeroed once the write is done
    // (not before: a queued write still reads it).
    const jobFrame = Buffer.concat([lenPrefix, jobBytes]);
    jobBytes.fill(0);
    child.stdin.write(jobFrame, () => jobFrame.fill(0));

    const ws = new WebSocket(zkUrl);
    ws.binaryType = "arraybuffer";
    const pending: Buffer[] = [];
    let wsOpen = false;

    child.stdout.on("data", (chunk: Buffer) => {
      if (wsOpen && ws.readyState === WebSocket.OPEN) ws.send(chunk);
      else pending.push(chunk);
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new ProverError(`zk timeout (${timeoutMs}ms) for ${job.proof}`)),
          timeoutMs,
        );
        failChild = (err) => reject(new ProverError(String(err)));
        if (earlyChildError) failChild(earlyChildError);
        onChildClose = (code) => {
          if (code === 0 && wsOpen) resolve();
          else if (code === 0) reject(new ProverError(`cu-prover exited before the ${job.proof} proof socket opened`));
          else reject(new ProverError(`cu-prover exited ${code} for ${job.proof}`));
        };
        if (closedWith !== undefined) onChildClose(closedWith);
        // The node may refuse the proof connection before any proof runs
        // (the socket closes or errors without opening): fail at once
        // instead of waiting for the timeout.
        ws.onerror = () => reject(new ProverError(`zk ws error for ${job.proof}`));
        ws.onclose = () => reject(new ProverError(`zk ws closed before the ${job.proof} proof started`));
        ws.onopen = () => {
          wsOpen = true;
          for (const chunk of pending) ws.send(chunk);
          pending.length = 0;
          // The node's bytes are bounded by what cu-prover has read: a node
          // outrunning it fails the proof instead of growing the buffer.
          const budget = new StdinBudget();
          ws.onmessage = (ev: MessageEvent) => {
            const data = ev.data as ArrayBuffer | ArrayBufferView;
            let bytes: Buffer;
            if (data instanceof ArrayBuffer) bytes = Buffer.from(data);
            else if (ArrayBuffer.isView(data)) bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
            else return;
            if (!budget.write(child.stdin, bytes)) {
              reject(new ProverError(`cu-prover stdin: more than ${budget.limit} bytes not yet read for ${job.proof}`));
            }
          };
          ws.onerror = () => reject(new ProverError(`zk ws error for ${job.proof}`));
          ws.onclose = () => {
            try {
              child.stdin.end();
            } catch {
              /* ignore */
            }
          };
        };
      });
    } finally {
      if (timer) clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  }
}
