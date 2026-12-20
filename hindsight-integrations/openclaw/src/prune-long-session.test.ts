// Long-context proof: a desk that works for many turns with hundreds of tool calls, driven through
// the real engine, the real ledger file and a real host transcript store (compressed rows). Nothing
// is stubbed, so a lost wire between the engine, the ledger and the prune shows up here.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countPromptTokens } from "./token-count.js";

type Msg = Record<string, any>;
type Ledger = typeof import("./session-ledger.js");
type Engine = ReturnType<typeof import("./context-engine.js").createContextEngine>;

const SID = "host-session";
const BUDGET = 60_000;
const PROVIDER_RATIO = 1.1;
const TAIL_USER_TURNS = 8;
const WORDS =
  "ledger prune desk review branch commit schema queue retry window digest marker topic anchor route merge".split(
    " "
  );

let root = "";
let logs: string[] = [];
const log = { info: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m) };
const matching = (re: RegExp) => logs.filter((l) => re.test(l));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hs-long-session-"));
  logs = [];
});

let openLedgerModule: Ledger | undefined;
afterEach(() => {
  openLedgerModule?.closeAllLedgers();
  openLedgerModule = undefined;
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* Windows releases SQLite handles late */
  }
});

function prose(seed: number, words: number): string {
  const out: string[] = [];
  for (let i = 0; i < words; i++)
    out.push(WORDS[(seed * 7 + i * 13 + ((seed + i) % 5)) % WORDS.length]);
  return out.join(" ");
}

const textOf = (m: Msg) =>
  typeof m?.content?.[0]?.text === "string" ? (m.content[0].text as string) : "";
const isTombstone = (m: Msg) =>
  m.role === "assistant" && /^\[(Astinus|injected context)/.test(textOf(m));
const callIds = (m: Msg): string[] =>
  m.role === "assistant" && Array.isArray(m.content)
    ? m.content.filter((b: Msg) => b.type === "toolCall").map((b: Msg) => b.id)
    : [];

function expectPaired(view: Msg[]): void {
  const open = new Set<string>();
  for (const m of view) {
    if (m.role === "toolResult") {
      expect(open.delete(m.toolCallId), `result ${m.toolCallId} follows its call`).toBe(true);
    }
    for (const id of callIds(m)) open.add(id);
  }
  expect([...open]).toEqual([]);
}

/** One desk: a host transcript on disk plus the list the host would pass to assemble. */
class Desk {
  budget = BUDGET;
  readonly hostDbPath: string;
  readonly messages: Msg[] = [];
  private readonly host: DatabaseSync;
  private seq = 0;
  private turnNo = 0;
  private turnStart = 0;
  ledger!: Ledger;
  engine!: Engine;

  constructor(readonly key: string) {
    this.hostDbPath = join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
    mkdirSync(dirname(this.hostDbPath), { recursive: true });
    this.host = new DatabaseSync(this.hostDbPath);
    this.host.exec(
      "PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF;" +
        "CREATE TABLE IF NOT EXISTS transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB, event_utf8_bytes INTEGER);" +
        "CREATE TABLE IF NOT EXISTS transcript_event_identities (session_id TEXT, event_id TEXT, seq INTEGER, created_at INTEGER);"
    );
  }

  /** A gateway start: fresh module state, so caches, open ledgers and calibration are all gone. */
  async start(
    policy?: { pruneAtPressure?: number; pruneToPressure?: number },
    promptCapture = false
  ): Promise<void> {
    openLedgerModule?.closeAllLedgers();
    vi.resetModules();
    this.ledger = await import("./session-ledger.js");
    openLedgerModule = this.ledger;
    const { createContextEngine } = await import("./context-engine.js");
    this.engine = createContextEngine(log, {
      hostStateRoot: root,
      getPolicy: () => policy,
      getPromptCapture: () => promptCapture,
    });
  }

  append(message: Msg): number {
    this.seq++;
    const bytes = Buffer.from(
      JSON.stringify({ id: `ev-${this.seq}`, type: "message", message }),
      "utf8"
    );
    this.host
      .prepare("INSERT INTO transcript_events VALUES (?,?,?,?,?)")
      .run(SID, this.seq, null, zstdCompressSync(bytes), bytes.length);
    this.host
      .prepare("INSERT INTO transcript_event_identities VALUES (?,?,?,?)")
      .run(SID, `ev-${this.seq}`, this.seq, this.seq);
    this.messages.push(message);
    return this.seq;
  }

  async assemble(): Promise<{ messages: Msg[]; estimatedTokens: number; promptAuthority: string }> {
    return (await this.engine.assemble({
      messages: this.messages.slice(),
      sessionKey: this.key,
      sessionId: SID,
      tokenBudget: this.budget,
    })) as never;
  }

  user(text: string): void {
    this.turnNo++;
    this.turnStart = this.append({
      role: "user",
      idempotencyKey: `u-${this.turnNo}`,
      timestamp: 1_000_000 + this.seq,
      content: [{ type: "text", text }],
    });
  }

  toolLoop(call: number, words: number, promptTokens: number): void {
    const id = `call-${this.turnNo}-${call}`;
    this.append({
      role: "assistant",
      idempotencyKey: `a-${id}`,
      timestamp: 1_000_000 + this.seq,
      usage: { input: promptTokens },
      content: [
        { type: "thinking", thinking: prose(this.seq, 30) },
        { type: "toolCall", id, name: "exec", arguments: { command: prose(this.seq + 1, 12) } },
      ],
    });
    this.append({
      role: "toolResult",
      toolCallId: id,
      idempotencyKey: `r-${id}`,
      timestamp: 1_000_000 + this.seq,
      content: [{ type: "text", text: prose(this.seq + 2, words) }],
    });
  }

  finish(promptTokens: number): { lo: number; hi: number } {
    const hi = this.append({
      role: "assistant",
      idempotencyKey: `f-${this.turnNo}`,
      timestamp: 1_000_000 + this.seq,
      usage: { input: promptTokens },
      content: [{ type: "text", text: `turn ${this.turnNo} done` }],
    });
    const lo = this.turnStart;
    expect(
      this.ledger.insertCommittedTurn(
        {
          sessionKey: this.key,
          agentId: "main",
          hostDbPath: this.hostDbPath,
          sessionId: SID,
          seqStart: lo,
          seqEnd: hi,
          generation: "gen-1",
          advancementKey: `turn-${this.turnNo}`,
          heartbeat: false,
        },
        (m) => void logs.push(m)
      ).ok
    ).toBe(true);
    return { lo, hi };
  }

  commitSetup(): void {
    this.ledger.configureSessionLedger(root);
  }

  /** What the Astinus pass writes: an anchored digest mark waiting for the next prune. */
  propose(lo: number, hi: number, digest: string): void {
    this.sql((db) =>
      db
        .prepare(
          "INSERT INTO marks (session_id, seq_start, seq_end, kind, action, digest, reason, proposed_at, anchor_first_event, anchor_last_event) VALUES (?,?,?,'turn','digest',?,'off-topic',1,?,?)"
        )
        .run(SID, lo, hi, digest, `ev-${lo}`, `ev-${hi}`)
    );
  }

  sql<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.ledger.ledgerPath(this.key));
    db.exec("PRAGMA busy_timeout = 2000");
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  prunes(): Array<{
    epoch: number;
    admitted: number;
    dropped: number;
    fallback_mark_id: number | null;
  }> {
    return this.sql((db) => db.prepare("SELECT * FROM prunes ORDER BY epoch").all()) as never;
  }

  epoch(): number {
    return this.sql((db) =>
      Number((db.prepare("SELECT prune_epoch e FROM meta").get() as Msg).e ?? 0)
    );
  }

  tail(list: Msg[]): Msg[] {
    let users = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].role === "user" && ++users === TAIL_USER_TURNS) return list.slice(i);
    }
    return list;
  }
}

const tokens = (out: { estimatedTokens: number }) =>
  Math.round(out.estimatedTokens * PROVIDER_RATIO);

describe("long session through the real engine", () => {
  it("prunes again and again, drops old tombstones, and survives restarts and idle closes", async () => {
    const desk = new Desk("agent:main:telegram:group:-100:topic:7");
    desk.budget = 30_000;
    await desk.start();
    desk.commitSetup();
    let previous: Msg[] = [];
    let previousEpoch = 0;
    let peak = 0;
    const retiredDigests = new Set<string>();
    const tombstonesByEpoch = new Map<number, string[]>();

    for (let turn = 1; turn <= 150; turn++) {
      if (turn % 17 === 0) await desk.start();
      if (turn % 11 === 0) desk.ledger.sweepIdleLedgers(-1);
      desk.user(`request ${turn}: ${prose(turn, 20)}`);
      let used = 0;
      for (let call = 1; call <= 5; call++) {
        const out = await desk.assemble();
        const epoch = turn === 1 ? 0 : desk.epoch();
        used = Math.round(countPromptTokens(out.messages as never).total * PROVIDER_RATIO);
        peak = Math.max(peak, used / desk.budget);
        expectPaired(out.messages);
        expect(out.messages[0]).toEqual(desk.messages[0]);
        expect(desk.tail(out.messages)).toEqual(desk.tail(desk.messages));
        if (epoch === previousEpoch) {
          expect(out.messages.slice(0, previous.length)).toEqual(previous);
        } else {
          expect(epoch).toBe(previousEpoch + 1);
          for (const text of tombstonesByEpoch.get(previousEpoch) ?? []) retiredDigests.add(text);
        }
        const stones = out.messages.filter(isTombstone).map(textOf);
        for (const text of stones) expect(retiredDigests.has(text), `stale: ${text}`).toBe(false);
        tombstonesByEpoch.set(epoch, stones);
        if (epoch > 0) expect(out.promptAuthority).toBe("assembled");
        previous = out.messages;
        previousEpoch = epoch;
        desk.toolLoop(call, 60, used);
      }
      const { lo, hi } = desk.finish(used);
      if (turn % 4 === 0) desk.propose(lo, hi, `detour in turn ${turn}`);
    }

    const rawPeak = countPromptTokens(desk.messages as never).total / desk.budget;
    const prunes = desk.prunes();
    expect(rawPeak).toBeGreaterThan(2.5);
    expect(prunes.length).toBeGreaterThanOrEqual(4);
    expect(prunes.map((p) => p.epoch)).toEqual(prunes.map((_, i) => i + 1));
    expect(prunes.some((p) => p.admitted > 0)).toBe(true);
    expect(prunes.slice(1).every((p) => p.dropped > 0)).toBe(true);
    expect(retiredDigests.size).toBeGreaterThan(0);
    expect(peak).toBeLessThan(0.7);
    expect(matching(/not committed|mark application failed|marks unavailable/)).toEqual([]);
  }, 120_000);
});

/** A desk grown past the prune line, whose ledger has only the turns the host committed. */
async function grownDesk(key: string, turns = 24): Promise<Desk> {
  const desk = new Desk(key);
  await desk.start({ pruneAtPressure: 99 });
  desk.commitSetup();
  for (let turn = 1; turn <= turns; turn++) {
    desk.user(`request ${turn}`);
    for (let call = 1; call <= 5; call++) desk.toolLoop(call, 260, 0);
    desk.finish(0);
  }
  return desk;
}

describe("prune edge cases through the real engine", { timeout: 60_000 }, () => {
  it("saves the next epoch on a ledger that was already pruned", async () => {
    const desk = await grownDesk("agent:main:already-pruned");
    desk.sql((db) => {
      db.exec("UPDATE meta SET prune_epoch = 26");
      const add = db.prepare(
        "INSERT INTO prunes (epoch, at, tokens_before, tokens_after, admitted, dropped) VALUES (?,1,1,1,1,1)"
      );
      for (let e = 1; e <= 26; e++) add.run(e);
    });
    await desk.start();
    const out = await desk.assemble();
    expect(out.messages.length).toBeLessThan(desk.messages.length);
    expect(desk.epoch()).toBe(27);
    expect(desk.prunes().at(-1)?.epoch).toBe(27);
  });

  it("trims the first view after a restart and repeats it byte for byte", async () => {
    const desk = await grownDesk("agent:main:cold-start");
    await desk.start();
    const first = await desk.assemble();
    expect(first.messages.length).toBeLessThan(desk.messages.length);
    await desk.start();
    const second = await desk.assemble();
    expect(JSON.stringify(second.messages)).toBe(JSON.stringify(first.messages));
    expect(desk.prunes()).toHaveLength(1);
  });

  it("trims a chat with no marks at all by cutting its oldest turns", async () => {
    const desk = await grownDesk("agent:main:no-marks");
    expect(desk.sql((db) => (db.prepare("SELECT count(*) n FROM marks").get() as Msg).n)).toBe(0);
    await desk.start();
    const out = await desk.assemble();
    expect(out.messages.filter(isTombstone)).toHaveLength(1);
    expect(desk.prunes()[0].fallback_mark_id).not.toBeNull();
  });

  it("records a first prune that only admits marks", async () => {
    const desk = await grownDesk("agent:main:admit-only");
    const rows = desk.sql((db) =>
      db.prepare("SELECT seq_start lo, seq_end hi FROM turns ORDER BY turn_id").all()
    ) as Array<{ lo: number; hi: number }>;
    for (const [i, r] of rows.slice(1, 15).entries()) desk.propose(r.lo, r.hi, `detour ${i}`);
    await desk.start({ pruneAtPressure: 0.6, pruneToPressure: 0.59 });
    await desk.assemble();
    expect(desk.prunes()).toEqual([
      expect.objectContaining({ epoch: 1, admitted: 14, dropped: 0, fallback_mark_id: null }),
    ]);
  });

  it("upgrades a ledger from before the anchor columns and the prunes table, then prunes it", async () => {
    const desk = await grownDesk("agent:main:old-ledger");
    desk.ledger.closeAllLedgers();
    desk.sql((db) => {
      db.exec("DROP TABLE prunes");
      for (const c of ["anchor_first_event", "anchor_last_event", "retired_at", "prune_epoch"]) {
        db.exec(`ALTER TABLE marks DROP COLUMN ${c}`);
      }
      db.exec("ALTER TABLE meta DROP COLUMN prune_epoch");
      db.exec(
        "INSERT INTO marks (session_id, seq_start, seq_end, kind, action, digest, reason, proposed_at, applied_at) VALUES ('host-session',5,9,'turn','digest','legacy','old',1,1)"
      );
    });
    await desk.start();
    const out = await desk.assemble();
    expect(out.messages.length).toBeLessThan(desk.messages.length);
    expect(desk.epoch()).toBe(1);
    expect(out.messages.map(textOf).join("\n")).not.toContain("legacy");
    expect(matching(/no such|unavailable/)).toEqual([]);
  });

  it("serves the whole steady view and names the reason when a prune cannot be saved", async () => {
    const desk = await grownDesk("agent:main:save-fails");
    desk.sql((db) =>
      db.exec(
        "CREATE TRIGGER no_prunes BEFORE INSERT ON prunes BEGIN SELECT RAISE(ABORT, 'disk quota'); END"
      )
    );
    await desk.start();
    const out = await desk.assemble();
    expect(out.messages).toEqual(desk.messages);
    expect(desk.epoch()).toBe(0);
    expect(desk.sql((db) => (db.prepare("SELECT count(*) n FROM marks").get() as Msg).n)).toBe(0);
    expect(matching(/not committed \(ledger write failed: disk quota\)/)).toHaveLength(1);
    desk.sql((db) => db.exec("DROP TRIGGER no_prunes"));
    expect((await desk.assemble()).messages.length).toBeLessThan(desk.messages.length);
    expect(desk.epoch()).toBe(1);
  });

  it("keeps pruning after the host compacted the chat, and leaves its summary in place", async () => {
    const desk = await grownDesk("agent:main:host-compacted", 40);
    await desk.start();
    await desk.assemble();
    expect(desk.epoch()).toBe(1);
    const cut = desk.messages.findIndex((m) => m.idempotencyKey === "u-15");
    const summary = { role: "compactionSummary", summary: "what happened before", timestamp: 1 };
    desk.messages.splice(0, cut, summary);
    await desk.start({ pruneAtPressure: 99 });
    desk.commitSetup();
    for (let turn = 0; turn < 20; turn++) {
      desk.user("after the compaction");
      for (let call = 1; call <= 5; call++) desk.toolLoop(call, 260, 0);
      desk.finish(0);
    }
    await desk.start();
    const out = await desk.assemble();
    expect(out.messages[0]).toEqual(summary);
    expect(out.messages[1]).toEqual(desk.messages[1]);
    expect(out.messages.length).toBeLessThan(desk.messages.length);
    expectPaired(out.messages);
    expect(desk.epoch()).toBe(2);
    expect(out.messages.filter(isTombstone)).toHaveLength(1);
  });

  // The protected tail is counted in user turns, so a few turns full of tool work can fill the
  // budget on their own. Nothing is then left to prune and the host's compaction is the backstop.
  it("never trims when the last eight user turns hold everything", async () => {
    const desk = await grownDesk("agent:main:tail-only", 8);
    await desk.start({ pruneAtPressure: 0.05, pruneToPressure: 0.01 });
    const out = await desk.assemble();
    expect(out.messages).toEqual(desk.messages);
    expect(desk.prunes()).toEqual([]);
  });

  it("does not trim early after a restart because the rough estimate reads high", async () => {
    const desk = await grownDesk("agent:main:cold-scale");
    const { estimateTokensHost } = await import("./assemble-marks.js");
    const real = countPromptTokens(desk.messages as never).total / BUDGET;
    const rough = estimateTokensHost(desk.messages) / BUDGET;
    expect(rough).toBeGreaterThan(real * 1.2);
    await desk.start({ pruneAtPressure: (real + rough) / 2 });
    expect((await desk.assemble()).messages).toEqual(desk.messages);
    expect(desk.prunes()).toEqual([]);
    await desk.start({ pruneAtPressure: real * 0.98 });
    expect((await desk.assemble()).messages.length).toBeLessThan(desk.messages.length);
  });

  it("captures the view before and after a prune only when promptCapture is on", async () => {
    const desk = await grownDesk("agent:main:captured");
    const store = join(root, "workspace", "state", "astinus", "prompt-capture");
    await desk.start(undefined, false);
    await desk.assemble();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(existsSync(store)).toBe(false);
    await desk.start(undefined, true);
    const out = await desk.assemble();
    const { FsTurnStore } = await import("./prompt-capture-fs.js");
    const turns = new FsTurnStore(store);
    await vi.waitFor(async () => expect(await turns.list(desk.key)).toHaveLength(1), 10_000);
    const [id] = await turns.list(desk.key);
    const saved = await turns.read(desk.key, id);
    expect(saved?.engineLists?.before).toHaveLength(desk.messages.length);
    expect(saved?.engineLists?.after).toHaveLength(out.messages.length);
  });

  it("serves the pruned view even when the capture cannot be written", async () => {
    const desk = await grownDesk("agent:main:capture-fails");
    writeFileSync(join(root, "workspace", "state", "astinus", "prompt-capture"), "not a folder");
    await desk.start(undefined, true);
    expect((await desk.assemble()).messages.length).toBeLessThan(desk.messages.length);
    await vi.waitFor(
      () => expect(matching(/prompt capture (failed|skipped)/)).toHaveLength(1),
      10_000
    );
  });

  it("creates no ledger for unknown chats, cron runs or subagents", async () => {
    const desk = await grownDesk("agent:main:known", 2);
    await desk.start();
    const dir = join(root, "workspace", "state", "astinus");
    const before = readdirSync(dir).filter((f) => f.endsWith(".sqlite"));
    for (const key of ["agent:main:unknown", "agent:main:cron:job", "agent:main:subagent:x"]) {
      const out = await desk.engine.assemble({
        messages: desk.messages.slice(),
        sessionKey: key,
        sessionId: SID,
        tokenBudget: 10,
      });
      expect(out.messages).toEqual(desk.messages);
    }
    expect(readdirSync(dir).filter((f) => f.endsWith(".sqlite"))).toEqual(before);
  });
});
