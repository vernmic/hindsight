import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  closeAllLedgers,
  configureSessionLedger,
  insertCommittedTurn,
  LEDGER_SCHEMA_VERSION,
  ledgerPath,
  openSessionLedger,
  readMarksCached,
  type TurnInsert,
} from "./session-ledger.js";

const warn = (_m: string): void => {};
let root = "";

const turn = (key: string, adv: string, lo: number, hi: number): TurnInsert => ({
  sessionKey: key,
  agentId: "test",
  hostDbPath: "C:\\nonexistent\\openclaw-agent.sqlite",
  sessionId: "sid-" + key,
  seqStart: lo,
  seqEnd: hi,
  generation: "gen-1",
  advancementKey: adv,
  heartbeat: false,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "astinus-retire-"));
  configureSessionLedger(root);
});

afterEach(() => {
  closeAllLedgers();
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("legacy unanchored marks after the R36.1 gate was retired", () => {
  it("retires an old unanchored applied mark on reopen and leaves an anchored one live", () => {
    const key = "agent:test:retire1";
    expect(insertCommittedTurn(turn(key, "adv-r1", 1, 3), warn).ok).toBe(true);
    closeAllLedgers();

    const now = Date.now();
    const db = new DatabaseSync(ledgerPath(key));
    const ins = db.prepare(
      "INSERT INTO marks (session_id, seq_start, seq_end, kind, action, digest, reason, proposed_at, applied_at, anchor_first_event, anchor_last_event) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
    );
    ins.run("sid-" + key, 4, 6, "turn", "digest", "d", "legacy-unanchored", now, now, null, null);
    ins.run("sid-" + key, 7, 9, "turn", "digest", "d", "anchored", now, now, "ev-7", "ev-9");
    db.close();

    // Reopening runs the idempotent migration, which retires the unanchored applied mark.
    expect(insertCommittedTurn(turn(key, "adv-r2", 10, 12), warn).ok).toBe(true);
    const read = readMarksCached(key, warn);
    expect(read.ok).toBe(true);
    const marks = read.marks as Array<{ seq_start: number; retired_at?: number | null }>;
    const legacy = marks.find((m) => m.seq_start === 4);
    const anchored = marks.find((m) => m.seq_start === 7);
    expect(legacy?.retired_at ?? null).not.toBeNull();
    expect(anchored?.retired_at ?? null).toBeNull();
  });
});

describe("old ledger missing the anchor columns", () => {
  it("adds the three columns in place on open, keeps its rows, and survives a second open", () => {
    const key = "agent:test:old-anchors";
    const path = ledgerPath(key);
    mkdirSync(dirname(path), { recursive: true });
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE meta (
        session_key TEXT NOT NULL, agent_id TEXT NOT NULL, host_db_path TEXT NOT NULL,
        schema_version INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE marks (
        mark_id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq_start INTEGER NOT NULL, seq_end INTEGER NOT NULL,
        kind TEXT NOT NULL, action TEXT NOT NULL,
        digest TEXT, reason TEXT NOT NULL,
        stmt_age_s INTEGER, topic_dormancy_s INTEGER, pressure REAL,
        proposed_at INTEGER NOT NULL, applied_gen TEXT, applied_at INTEGER,
        view_tokens_before INTEGER, view_tokens_after INTEGER
      );
    `);
    old.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION};`);
    old.prepare(
      "INSERT INTO meta(session_key, agent_id, host_db_path, schema_version, created_at) VALUES(?,?,?,?,?)"
    ).run(key, "test", "host", LEDGER_SCHEMA_VERSION, 1);
    const ins = old.prepare(
      "INSERT INTO marks(session_id, seq_start, seq_end, kind, action, digest, reason, proposed_at, applied_at) VALUES(?,?,?,?,?,?,?,?,?)"
    );
    ins.run("sid-" + key, 4, 6, "turn", "digest", "old digest", "legacy-applied", 100, 100);
    ins.run("sid-" + key, 7, 9, "turn", "digest", "pending digest", "legacy-pending", 200, null);
    old.close();

    const first = openSessionLedger(key, "test", "host", warn);
    if (!first.ok) throw new Error(first.reason);
    const columns = new Map(
      (
        first.db.prepare("PRAGMA table_info(marks)").all() as Array<{
          name?: unknown;
          type?: unknown;
        }>
      ).map((c) => [String(c.name), String(c.type)])
    );
    expect(columns.get("anchor_first_event")).toBe("TEXT");
    expect(columns.get("anchor_last_event")).toBe("TEXT");
    expect(columns.get("retired_at")).toBe("INTEGER");

    const selectRows =
      "SELECT mark_id, seq_start, seq_end, digest, reason, applied_at, anchor_first_event, anchor_last_event, retired_at FROM marks ORDER BY mark_id";
    const rows = first.db.prepare(selectRows).all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      seq_start: 4,
      seq_end: 6,
      digest: "old digest",
      reason: "legacy-applied",
      applied_at: 100,
      anchor_first_event: null,
      anchor_last_event: null,
    });
    expect(rows[1]).toMatchObject({
      seq_start: 7,
      seq_end: 9,
      digest: "pending digest",
      reason: "legacy-pending",
      applied_at: null,
      anchor_first_event: null,
      anchor_last_event: null,
      retired_at: null,
    });
    // The retire UPDATE runs once the columns exist: the applied unanchored row is retired.
    expect(Number(rows[0]?.retired_at)).toBeGreaterThan(0);

    const read = readMarksCached(key, warn);
    expect(read.ok).toBe(true);
    expect(read.marks).toHaveLength(2);

    closeAllLedgers();
    const second = openSessionLedger(key, "test", "host", warn);
    if (!second.ok) throw new Error(second.reason);
    const again = second.db.prepare(selectRows).all() as Array<Record<string, unknown>>;
    expect(again).toEqual(rows);
    const names = (
      second.db.prepare("PRAGMA table_info(marks)").all() as Array<{ name?: unknown }>
    ).map((c) => String(c.name));
    for (const name of ["anchor_first_event", "anchor_last_event", "retired_at"]) {
      expect(names.filter((n) => n === name)).toHaveLength(1);
    }
  });
});
