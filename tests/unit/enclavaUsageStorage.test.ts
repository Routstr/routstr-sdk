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
      await usage.append(entry);
      const [row, legacy] = await createSqliteUsageTrackingDriver({ dbPath }).list();
      expect(row).toMatchObject(entry);
      expect(legacy).toMatchObject({ id: "legacy", satsCost: 2, totalTokens: 7 });
      expect(legacy).not.toHaveProperty("attestation");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
