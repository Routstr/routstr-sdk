import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryUsageTrackingDriver } from "../../storage/usageTracking/memory";
import { createSqliteUsageTrackingDriver } from "../../storage/usageTracking/sqlite";
import type { UsageTrackingEntry } from "../../storage/usageTracking/types";

const attestation = {
  bundle_sha256: "a".repeat(64),
  policy_sha256: "b".repeat(64),
  channel_spki_sha256: "c".repeat(64),
};
const releasedAttestation = { ...attestation, release_id: "d".repeat(64), listing_id: "e".repeat(64) };
const entry: UsageTrackingEntry = {
  id: "entry",
  timestamp: 100,
  modelId: "model",
  baseUrl: "https://provider.test/",
  requestId: "request",
  cost: 2,
  satsCost: 3,
  promptTokens: 4,
  completionTokens: 5,
  totalTokens: 9,
  attestation,
};

afterEach(() => vi.unstubAllGlobals());

describe("usage attestation storage", () => {
  it("round-trips the authorizing release id beside the appraisal hashes", async () => {
    const usage = createMemoryUsageTrackingDriver();
    const withRelease = { ...entry, attestation: releasedAttestation };
    await usage.append(withRelease);
    expect(await usage.list()).toEqual([withRelease]);
  });

  it("round-trips attestation through the memory usage driver", async () => {
    const usage = createMemoryUsageTrackingDriver();
    await usage.append(entry);
    expect(await usage.list()).toEqual([entry]);
  });

  it("round-trips attestation through IndexedDB without upgrading the schema", async () => {
    const factory = new IDBFactory();
    vi.stubGlobal("indexedDB", factory);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const { createIndexedDBUsageTrackingDriver } = await import("../../storage/usageTracking/indexedDB");
    const usage = createIndexedDBUsageTrackingDriver({ dbName: "attestation-roundtrip" });
    await usage.append(entry);
    expect(await usage.list()).toEqual([entry]);
    expect(await factory.databases()).toEqual([{ name: "attestation-roundtrip", version: 3 }]);
  });

  it("locks out a second upgrader before inspecting columns", async () => {
    const Database = (await import("better-sqlite3")).default;
    const dir = mkdtempSync(join(tmpdir(), "usage-upgrade-lock-"));
    const dbPath = join(dir, "usage.sqlite");
    const other = new Database(dbPath, { timeout: 0 });
    const original = Database.prototype.prepare;
    const probe = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: InstanceType<typeof Database>, sql: string) {
      if (/PRAGMA table_info/i.test(sql)) {
        // A different process would wait here instead of reading a stale schema.
        expect(() => other.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
      }
      return original.call(this, sql);
    });
    try {
      await createSqliteUsageTrackingDriver({ dbPath }).migrate();
      expect(probe).toHaveBeenCalledWith("PRAGMA table_info(usage_tracking)");
    } finally {
      probe.mockRestore();
      other.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back a failed upgrade and retries initialization on the same driver", async () => {
    const Database = (await import("better-sqlite3")).default;
    const dir = mkdtempSync(join(tmpdir(), "usage-upgrade-retry-"));
    const dbPath = join(dir, "usage.sqlite");
    const db = new Database(dbPath);
    try {
      // Name collision fails the last index creation, after column additions.
      db.exec("CREATE TABLE idx_usage_tracking_provider (id INTEGER)");
      const driver = createSqliteUsageTrackingDriver({ dbPath });
      await expect(driver.migrate()).rejects.toThrow(/already a table/);
      expect(db.prepare("PRAGMA table_info(usage_tracking)").all()).toEqual([]);
      db.exec("DROP TABLE idx_usage_tracking_provider");
      await Promise.all([driver.append(entry), driver.append({ ...entry, id: "second" })]);
      expect(await driver.count()).toBe(2);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds a nullable attestation column to old SQLite databases and persists the full appraisal", async () => {
    const Database = (await import("better-sqlite3")).default;
    const dir = mkdtempSync(join(tmpdir(), "usage-attestation-"));
    try {
      const dbPath = join(dir, "usage.sqlite");
      const old = new Database(dbPath);
      old.exec(`CREATE TABLE usage_tracking (
        id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, model_id TEXT NOT NULL,
        base_url TEXT NOT NULL, request_id TEXT NOT NULL, cost REAL NOT NULL,
        sats_cost REAL NOT NULL, prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL, client TEXT, session_id TEXT, tags TEXT
      );
      INSERT INTO usage_tracking VALUES ('legacy', 1, 'legacy-model', 'https://old.test/', 'legacy', 1, 2, 3, 4, 7, NULL, NULL, NULL);`);
      old.close();

      const usage = createSqliteUsageTrackingDriver({ dbPath });
      await usage.migrate();
      await usage.append({ ...entry, attestation: releasedAttestation });
      const [row, legacy] = await createSqliteUsageTrackingDriver({ dbPath }).list();
      expect(row).toMatchObject({ ...entry, attestation: releasedAttestation });
      expect(legacy).toMatchObject({ id: "legacy", satsCost: 2, totalTokens: 7 });
      expect(legacy).not.toHaveProperty("attestation");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
