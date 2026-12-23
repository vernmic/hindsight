// turn-note.ts - the turn_note tool (feature register L7; redaction design A.11-A.13, Vern 2026-10-12).
// The model keeps one note per turn: references and outstanding work it will need after the
// turn's interior is redacted. Two homes:
//   1. the transcript - the call itself; turn_middle redaction renders the newest note of a
//      redacted span into that span's tombstone (assemble-marks), so the note stays in view;
//   2. the session ledger - a second copy keyed by run, written only into a ledger that already
//      exists (this tool never creates a ledger file or touches its schema version).
// Repeat calls in a turn overwrite (A.13.2); the result echoes the stored note and its size.
// Never throws: a failed ledger write still returns the echo, with the failure named.

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "fs";

export interface TurnNoteOptions {
  /** Offer the turn_note tool. Default true (`enabled: false` turns it off). */
  enabled?: boolean;
}

/** Design A.13.1: 2 KB, about 1% of the prompt with ~10 notes resident. */
export const TURN_NOTE_MAX_BYTES = 2048;
export const TURN_NOTE_TOOL_NAME = "turn_note";
const CLIP_NOTICE = `\n[turn note clipped at ${TURN_NOTE_MAX_BYTES} bytes - write it tighter]`;

const DDL =
  "CREATE TABLE IF NOT EXISTS turn_notes (" +
  "run_id TEXT PRIMARY KEY, " +
  "updated_at TEXT NOT NULL, " +
  "note TEXT NOT NULL);";

const TOOL_CALL_TYPES = new Set(["toolCall", "tool_call", "toolUse", "tool_use", "function_call"]);

/** Note text plus refs, clipped to the cap on a character boundary. */
export function composeTurnNote(
  note: unknown,
  refs?: unknown
): { text: string; bytes: number; clipped: boolean } | null {
  const body = typeof note === "string" ? note.trim() : "";
  const refList = Array.isArray(refs)
    ? refs.filter((r): r is string => typeof r === "string" && r.trim() !== "").map((r) => r.trim())
    : [];
  if (!body && refList.length === 0) return null;
  let text = body + (refList.length ? `${body ? "\n" : ""}refs: ${refList.join("; ")}` : "");
  let bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= TURN_NOTE_MAX_BYTES) return { text, bytes, clipped: false };
  const room = TURN_NOTE_MAX_BYTES - Buffer.byteLength(CLIP_NOTICE, "utf8");
  text = Buffer.from(text, "utf8").subarray(0, room).toString("utf8").replace(/\uFFFD+$/, "") + CLIP_NOTICE;
  bytes = Buffer.byteLength(text, "utf8");
  return { text, bytes, clipped: true };
}

/** The composed note carried by one content block, when it is a turn_note call. */
export function turnNoteFromBlock(block: unknown): string | null {
  const b = (block ?? {}) as Record<string, unknown>;
  if (!TOOL_CALL_TYPES.has(typeof b.type === "string" ? b.type : "")) return null;
  if (b.name !== TURN_NOTE_TOOL_NAME) return null;
  let args = (b.arguments ?? b.input) as unknown;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  const a = (args ?? {}) as Record<string, unknown>;
  return composeTurnNote(a.note, a.refs)?.text ?? null;
}

/** The newest turn_note in a run of messages, or null. */
export function lastTurnNoteIn(messages: readonly unknown[]): string | null {
  let last: string | null = null;
  for (const m of messages) {
    const content = (m as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const note = turnNoteFromBlock(block);
      if (note !== null) last = note;
    }
  }
  return last;
}

const DESCRIPTION =
  "Keep this turn's note. Once a turn is several turns old its interior - reasoning, tool calls " +
  "and tool results - is replaced in your context by a one-line tombstone. What survives: the " +
  "message that started the turn, any user messages during it, your final message, and the " +
  "newest turn_note, which is printed inside the tombstone. The interior is not deleted; the " +
  "tombstone gives the seq range to read it back. Record what a later turn will need and the " +
  "final message does not say: paths you changed or must return to, urls, ids (run ids, session " +
  "keys, job ids), UNRECONCILED work (anything you dispatched, spawned or sent whose outcome you " +
  "have not seen - this stops you repeating work already running), findings, and what you meant " +
  "to do next. One note per turn: call again to replace it, re-sending it complete. Limit " +
  `${TURN_NOTE_MAX_BYTES} bytes; longer notes are clipped.`;

export const TURN_NOTE_PROMPT_GUIDANCE =
  "Before you finish a turn that produced anything you will need later (paths, ids, dispatched " +
  "work you have not seen finish, next steps), record it with turn_note; the turn's tool calls " +
  "and reasoning are removed from your context a few turns later and only the note is kept.";

/** One turn's turn_note tool. `ledgerFile` is the session ledger, or null when it has none. */
export function createTurnNoteTool(opts: { runId?: string; ledgerFile: string | null }) {
  return {
    name: TURN_NOTE_TOOL_NAME,
    label: "Turn Note",
    description: DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        note: {
          type: "string",
          description:
            "The complete note for this turn: done, still running (unreconciled), uncertain, next.",
        },
        refs: {
          type: "array",
          items: { type: "string" },
          description: "Pointers you will need later: paths, urls, ids, seq ranges.",
        },
      },
      required: ["note"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const composed = composeTurnNote(params?.note, params?.refs);
      if (!composed) {
        return {
          content: [{ type: "text" as const, text: "turn note not stored: the note is empty" }],
          details: { stored: false },
        };
      }
      let ledger = "no session ledger";
      if (opts.ledgerFile && existsSync(opts.ledgerFile)) {
        try {
          const db = new DatabaseSync(opts.ledgerFile);
          try {
            db.exec("PRAGMA busy_timeout = 2000;");
            db.exec(DDL);
            db.prepare(
              "INSERT INTO turn_notes(run_id, updated_at, note) VALUES(?,?,?) " +
                "ON CONFLICT(run_id) DO UPDATE SET updated_at = excluded.updated_at, note = excluded.note"
            ).run(opts.runId || "unknown-run", new Date().toISOString(), composed.text);
            ledger = "ledger copy kept";
          } finally {
            db.close();
          }
        } catch (e) {
          ledger = "ledger copy failed: " + (e instanceof Error ? e.message : String(e));
        }
      }
      const head =
        `turn note stored (${composed.bytes} of ${TURN_NOTE_MAX_BYTES} bytes` +
        `${composed.clipped ? ", clipped" : ""}; ${ledger}). Stored note:`;
      return {
        content: [{ type: "text" as const, text: `${head}\n${composed.text}` }],
        details: { stored: true, bytes: composed.bytes, clipped: composed.clipped, ledger },
      };
    },
  };
}
