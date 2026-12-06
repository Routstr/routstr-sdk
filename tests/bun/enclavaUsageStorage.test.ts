import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunSqliteUsageTrackingDriver } from "../../storage/usageTracking/bunSqlite";

test("Bun SQLite migrates old rows without inventing attestation data and persists new metadata", async () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-attestation-bun-"));
  try {
    const dbPath = join(dir, "usage.sqlite");
    const old = new Database(dbPath);
    old.run(`CREATE TABLE usage_tracking (
      id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, model_id TEXT NOT NULL,
      base_url TEXT NOT NULL, request_id TEXT NOT NULL, cost REAL NOT NULL,
      sats_cost REAL NOT NULL, prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL, client TEXT, session_id TEXT, tags TEXT
    )`);
    old.run("INSERT INTO usage_tracking VALUES ('legacy', 1, 'model', 'https://p.test/', 'legacy', 1, 2, 3, 4, 7, NULL, NULL, NULL)");
    old.close();

    const driver = createBunSqliteUsageTrackingDriver({ dbPath, sqlite: { Database } });
    const [legacy] = await driver.list();
    expect(legacy).toMatchObject({ id: "legacy", satsCost: 2, totalTokens: 7 });
    expect(legacy).not.toHaveProperty("attestation");
    const attestation = {
      bundle_sha256: "a".repeat(64),
      policy_sha256: "b".repeat(64),
      channel_spki_sha256: "c".repeat(64),
      release_id: "d".repeat(64), listing_id: "e".repeat(64),
    };
    await driver.append({ ...legacy, id: "current", timestamp: 2, attestation });
    const [row] = await createBunSqliteUsageTrackingDriver({ dbPath, sqlite: { Database } }).list();
    expect(row).toMatchObject({ id: "current", attestation });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bun holds a write lock while inspecting columns and rolls back on setup failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-upgrade-bun-"));
  const dbPath = join(dir, "usage.sqlite");
  const other = new Database(dbPath);
  let inspections = 0;
  class ProbeDatabase extends Database {
    override query(sql: string) {
      if (/PRAGMA table_info/i.test(sql)) {
        inspections++;
        expect(() => other.run("BEGIN IMMEDIATE")).toThrow(/locked/);
      }
      return super.query(sql);
    }
  }
  const open = () => createBunSqliteUsageTrackingDriver({ dbPath, sqlite: { Database: ProbeDatabase } });
  try {
    other.run("PRAGMA busy_timeout = 0");
    other.run("CREATE TABLE idx_usage_tracking_provider (id INTEGER)");
    expect(open).toThrow(/already a table/);
    expect(other.query("PRAGMA table_info(usage_tracking)").all()).toEqual([]);
    other.run("DROP TABLE idx_usage_tracking_provider");
    open();
    expect(inspections).toBe(2);
  } finally {
    other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
