// Feature register L7: the turn_note tool was lost in the 11-15 rebuild, and the version before
// it only appended to a table nothing read. These tests hold the design's semantics (A.11-A.13):
// the redactor prints the newest note in the tombstone, repeat calls replace, 2 KB cap, echo.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMarks, estimateTokensHost, type LedgerMark } from "./assemble-marks.js";
import registerPlugin from "./index.js";
import { ledgerPathUnder } from "./session-ledger.js";
import { composeTurnNote, TURN_NOTE_MAX_BYTES } from "./turn-note.js";
import type { MoltbotPluginAPI, PluginTool, PluginToolContext, ServiceConfig } from "./types.js";

const dirs: string[] = [];
let service: ServiceConfig | undefined;
afterEach(async () => {
  await service?.stop();
  service = undefined;
  vi.unstubAllGlobals();
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows handle lag */ }
  }
});

type Msg = Record<string, unknown>;
const DESK = "agent:main:telegram:group:-100500:topic:22";

const noteCall = (id: string, args: unknown): Msg => ({
  role: "assistant",
  content: [
    { type: "thinking", thinking: "r".repeat(300) },
    { type: "toolCall", id, name: "turn_note", arguments: args },
  ],
});
const result = (id: string): Msg => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: "turn note stored" }] });

/** One turn per entry of `interiors`, each followed by 8 filler turns so the span is old. */
function redact(interior: Msg[], seqStart: number) {
  const dir = mkdtempSync(join(tmpdir(), "turn-note-"));
  dirs.push(dir);
  const dbPath = join(dir, "host.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT)");
  const ins = db.prepare("INSERT INTO transcript_events (session_id, seq, event_json) VALUES (?,?,?)");
  const messages: Msg[] = [];
  const push = (m: Msg) => {
    const seq = messages.length + 1;
    const withKey = { ...m, idempotencyKey: `ik-${seq}` };
    messages.push(withKey);
    ins.run("sid-tn", seq, JSON.stringify({ message: withKey }));
  };
  push({ role: "user", content: [{ type: "text", text: "do the work" }] });
  for (const m of interior) push(m);
  push({ role: "assistant", content: [{ type: "text", text: "done" }] });
  const turnEnd = messages.length;
  for (let t = 0; t < 8; t++) {
    push({ role: "user", content: [{ type: "text", text: `later ${t}` }] });
    push({ role: "assistant", content: [{ type: "text", text: `reply ${t}` }] });
  }
  db.close();
  const mark = { mark_id: 7, session_id: "sid-tn", seq_start: seqStart, seq_end: turnEnd, kind: "turn",
                 action: "turn_middle", applied_at: 1, reason: "turn_middle: interior redactable" } as unknown as LedgerMark;
  const budget = Math.max(1, Math.ceil(estimateTokensHost(messages) / 0.5));
  const res = applyMarks(messages, [mark], { sessionKey: "tn", hostDbPath: dbPath, sessionId: "sid-tn", tokenBudget: budget, turnCounter: 500 });
  const tombstones = (res.messages as Msg[])
    .map((m) => (m.content as Array<{ type: string; text?: string }>)?.[0]?.text ?? "")
    .filter((t) => t.startsWith("[Astinus: turn interior redacted"));
  return { res, tombstones };
}

describe("turn_middle redaction keeps the turn note", () => {
  it("prints the newest note of the span in its tombstone; an earlier one is replaced", () => {
    const { res, tombstones } = redact(
      [
        noteCall("n1", { note: "first draft" }),
        result("n1"),
        { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "exec", arguments: { command: "x" } }] },
        result("e1"),
        noteCall("n2", JSON.stringify({ note: "spawned run r-42, not seen finish", refs: ["seq 10-20"] })),
        result("n2"),
      ],
      1,
    );
    expect(res.changed).toBe(true);
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0]).toContain("[turn note, kept through redaction]\nspawned run r-42, not seen finish\nrefs: seq 10-20");
    expect(JSON.stringify(res.messages)).not.toContain("first draft");
  });

  it("keeps a note whose call sits on a kept boundary, whose arguments are emptied", () => {
    const { tombstones } = redact(
      [noteCall("n1", { note: "boundary note" }), result("n1"),
       { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "exec", arguments: { command: "x" } }] }, result("e1")],
      2,
    );
    expect(tombstones.join("\n")).toContain("boundary note");
  });

  it("leaves the tombstone unchanged when the turn wrote no note", () => {
    const { tombstones } = redact(
      [{ role: "assistant", content: [{ type: "toolCall", id: "e1", name: "exec", arguments: { command: "x" } }] }, result("e1")],
      1,
    );
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0]).not.toContain("turn note");
  });
});

async function loadTools(turnNote: Record<string, unknown> | undefined) {
  const root = mkdtempSync(join(tmpdir(), "turn-note-root-"));
  dirs.push(root);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/version")) return Response.json({ api_version: "1.1.0", features: {} });
      return Response.json({});
    }),
  );
  const factories: Array<{ factory: (ctx: PluginToolContext) => PluginTool[] | null; names?: string[]; promptGuidance?: string }> = [];
  const api = {
    config: {
      plugins: {
        entries: {
          "hindsight-openclaw": {
            config: {
              hindsightApiUrl: "https://hindsight.test",
              retainQueuePath: join(root, "queue.jsonl"),
              dynamicBankId: false,
              bankId: "b",
              autoRecall: false,
              autoRetain: false,
              logLevel: "off",
              ...(turnNote ? { turnNote } : {}),
            },
          },
        },
      },
    },
    runtime: { state: { resolveStateDir: () => root } },
    registerService: (registered: ServiceConfig) => {
      service = registered;
    },
    on: () => {},
    registerTool: (factory: any, opts?: { names?: string[]; promptGuidance?: string }) => {
      factories.push({ factory, ...opts });
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as MoltbotPluginAPI;
  registerPlugin(api);
  await service!.start();
  const entry = factories.find((f) => f.names?.includes("turn_note"));
  return { root, entry, factories };
}

const textOf = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join("");

describe("turn_note tool wired through the plugin entry", () => {
  it("is offered by default, withheld only when disabled, with its prompt guidance", async () => {
    const off = await loadTools({ enabled: false });
    expect(off.entry?.factory({ sessionKey: DESK, runId: "r1" })).toBeNull();
    await service?.stop();
    service = undefined;
    for (const config of [undefined, {}]) {
      const on = await loadTools(config);
      expect(on.entry?.promptGuidance).toContain("turn_note");
      const tools = on.entry!.factory({ sessionKey: DESK, runId: "r1" })!;
      expect(tools.map((t) => t.name)).toEqual(["turn_note"]);
      await service?.stop();
      service = undefined;
    }
  });

  it("declares every registered tool name in the manifest's contracts.tools", async () => {
    // The host refuses a registration whose names are not declared there
    // ("plugin must declare contracts.tools for: ..."), and logs it without failing the load.
    const { factories } = await loadTools({ enabled: true });
    const manifest = JSON.parse(
      readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8")
    ) as { contracts?: { tools?: string[] } };
    const declared = new Set(manifest.contracts?.tools ?? []);
    const registered = factories.flatMap((f) => f.names ?? []);
    expect(registered).toContain("turn_note");
    expect(registered.filter((name) => !declared.has(name))).toEqual([]);
  });

  it("replaces the turn's ledger row on a repeat call and echoes the stored note", async () => {
    const { root, entry } = await loadTools({ enabled: true });
    const ledger = ledgerPathUnder(root, DESK);
    mkdirSync(dirname(ledger), { recursive: true });
    new DatabaseSync(ledger).close();
    const [tool] = entry!.factory({ sessionKey: DESK, runId: "run-9" })!;
    await tool.execute("c1", { note: "first" });
    const second = await tool.execute("c2", { note: "second", refs: ["a.md"] });
    expect(textOf(second)).toContain("ledger copy kept");
    expect(textOf(second)).toContain("Stored note:\nsecond\nrefs: a.md");
    const db = new DatabaseSync(ledger, { readOnly: true });
    try {
      expect(db.prepare("SELECT run_id, note FROM turn_notes").all()).toEqual([
        { run_id: "run-9", note: "second\nrefs: a.md" },
      ]);
    } finally {
      db.close();
    }
  });

  it("never creates a ledger file, and still echoes without one", async () => {
    const { root, entry } = await loadTools({ enabled: true });
    const [tool] = entry!.factory({ sessionKey: DESK, runId: "r1" })!;
    const out = await tool.execute("c1", { note: "kept in the transcript" });
    expect(textOf(out)).toContain("no session ledger");
    expect(existsSync(ledgerPathUnder(root, DESK))).toBe(false);
  });
});

describe("turn note size cap", () => {
  it("clips over-long notes on a character boundary with a notice", () => {
    const out = composeTurnNote("\u00e9".repeat(3000))!;
    expect(out.clipped).toBe(true);
    expect(out.bytes).toBeLessThanOrEqual(TURN_NOTE_MAX_BYTES);
    expect(out.text).toContain("[turn note clipped at 2048 bytes");
    expect(out.text).not.toContain("\uFFFD");
    expect(composeTurnNote("   ")).toBeNull();
  });
});
