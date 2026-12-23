// Recall trigger and Jev recall-query choice (12-20 design item 1; Vern 12-22: default on).
//
// Trigger (Vern 12-20: "dont want it firing every tool call should be triggered by turn start and
// reasoning blocks"): before_prompt_build runs on every prompt build of a run, including the
// tool-loop rebuilds inside it. Recall now fires at a turn start - the first build of a run, or a
// build whose user message differs from the one this session last recalled for (a steer or a run
// whose agent_end never arrived) - and on a rebuild only when the newest assistant message carries
// reasoning the session has not recalled for yet. A plain tool-call rebuild recalls nothing: the
// turn's earlier recall already sits in its user message.
//
// Query (Vern 12-20, Q3/Q4): Jev chooses what to search for among the user's message (composed as
// before), the stored derivations of the 2 newest ledger topics, the new reasoning block on a
// reasoning rebuild, and skip. Exactly one wins, so this is one Choice with an explicit skip option
// (P02 C-08, C-11/C-15). jev-1.13 leans toward the first option (P03 C-34); the remedy is to reorder
// and check (C-35), so the Choice is asked twice in one request, options forward and reversed, and
// the two probability vectors are averaged. Skip wins only when its averaged probability reaches
// `skipAbove` (12-22 A2/C4: a wrong skip loses every memory, a wrong search is caught by the gate);
// otherwise the best search option wins. Skip injects nothing that turn. Any Jev failure falls
// back to the composed message (the gate's rule).

import { createHash } from "node:crypto";
import {
  askSystemOne,
  type JevDeps,
  type ResolvedJevRecallGate,
  type SystemOneAnswer,
} from "./jev-recall-gate.js";

export type RecallTrigger = "turn-and-reasoning" | "every-build";

export function resolveRecallTrigger(raw: unknown): RecallTrigger {
  return raw === "every-build" ? "every-build" : "turn-and-reasoning";
}

/** The newest assistant message's reasoning text (thinking/reasoning blocks), or null. */
export function latestReasoning(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown } | null;
    if (!m || m.role !== "assistant") continue;
    if (!Array.isArray(m.content)) return null;
    const parts: string[] = [];
    for (const b of m.content as Array<Record<string, unknown> | null>) {
      if (!b || (b.type !== "thinking" && b.type !== "reasoning")) continue;
      const t = b.thinking ?? b.reasoning ?? b.text;
      if (typeof t === "string" && t.trim()) parts.push(t.trim());
    }
    return parts.length ? parts.join("\n\n") : null;
  }
  return null;
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

export type TriggerDecision =
  | { fire: false }
  | { fire: true; trigger: "turn-start" | "reasoning" | "every-build"; reasoning?: string };

const MAX_TRACKED_SESSIONS = 2000;

/** Per-session memory of what recall last fired for. */
export class RecallTriggerTracker {
  private readonly sessions = new Map<string, { userKey: string; reasoningSeen: string | null }>();

  decide(
    mode: RecallTrigger,
    sessionKey: string | undefined,
    input: { firstBuildOfRun: boolean; userText: string; messages: unknown }
  ): TriggerDecision {
    if (mode === "every-build") return { fire: true, trigger: "every-build" };
    // No session to track: keep the old behaviour.
    if (!sessionKey) return { fire: true, trigger: "turn-start" };
    const userKey = digest(input.userText.trim());
    const reasoning = latestReasoning(input.messages);
    const reasoningKey = reasoning ? digest(reasoning) : null;
    const state = this.sessions.get(sessionKey);
    if (!state || input.firstBuildOfRun || state.userKey !== userKey) {
      // The newest assistant reasoning at a turn start belongs to the previous turn: remember it
      // so it does not fire the next build.
      this.remember(sessionKey, { userKey, reasoningSeen: reasoningKey });
      return { fire: true, trigger: "turn-start" };
    }
    if (reasoning && reasoningKey !== state.reasoningSeen) {
      state.reasoningSeen = reasoningKey;
      return { fire: true, trigger: "reasoning", reasoning };
    }
    return { fire: false };
  }

  forget(sessionKey: string): void {
    this.sessions.delete(sessionKey);
  }

  private remember(key: string, value: { userKey: string; reasoningSeen: string | null }): void {
    this.sessions.delete(key);
    this.sessions.set(key, value);
    while (this.sessions.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }
}

/** How long a turn-start firing's result is reused for the same message in the same session. */
export const RECALL_REUSE_MS = 60_000;

/**
 * Per-session memory of the last turn-start firing (12-22 C7: the same turn recalled twice, 8 s
 * apart, same session and query hash). Keyed by the bare message's hash; holds the firing's
 * promise, so a second firing for the same message within RECALL_REUSE_MS reuses its result,
 * even while the first is still running. A rejected firing is forgotten.
 */
export class RecallFiringCache<T> {
  private readonly sessions = new Map<string, { key: string; at: number; value: Promise<T> }>();
  constructor(
    private readonly ttlMs = RECALL_REUSE_MS,
    private readonly now: () => number = () => Date.now()
  ) {}

  get(sessionKey: string, key: string): Promise<T> | null {
    const hit = this.sessions.get(sessionKey);
    return hit && hit.key === key && this.now() - hit.at <= this.ttlMs ? hit.value : null;
  }

  set(sessionKey: string, key: string, value: Promise<T>): void {
    this.sessions.delete(sessionKey);
    this.sessions.set(sessionKey, { key, at: this.now(), value });
    while (this.sessions.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    value.catch(() => this.drop(sessionKey, value));
  }

  /** Forgets the session's entry if it still holds `value`. */
  drop(sessionKey: string, value: Promise<T>): void {
    if (this.sessions.get(sessionKey)?.value === value) this.sessions.delete(sessionKey);
  }

  clear(): void {
    this.sessions.clear();
  }
}

// --- Topic derivations: provided by the enrich sidecar's ledger reader after merge. ---

export type TopicDerivationsProvider = (sessionKey: string) => Promise<string[]>;
const noDerivations: TopicDerivationsProvider = async () => [];
let derivationsProvider: TopicDerivationsProvider = noDerivations;

/** Installs the reader for the 2 newest topics' stored derivations (null restores the empty default). */
export function setTopicDerivationsProvider(provider: TopicDerivationsProvider | null): void {
  derivationsProvider = provider ?? noDerivations;
}

/** The stored derivations for a session, or [] on any failure (never costs the turn). */
export async function getTopicDerivations(sessionKey: string | undefined): Promise<string[]> {
  if (!sessionKey) return [];
  try {
    const got = await derivationsProvider(sessionKey);
    return Array.isArray(got) ? got.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
  } catch {
    return [];
  }
}

// --- Query choice ---

export type QueryCandidate = { key: string; text: string; source: "message" | "topic" | "reasoning" };

// Measured 12-22 on jev-1.13 (OC2 smoke + 8 messages x 2 contexts): without saying what the memory holds,
// Jev skipped "What did we decide about X?" whenever the recent turns looked routine (skip 0.60-0.83).
// Naming the memory's contents and making skip the exception cut skip to 0.02-0.32 on messages that need
// memory and kept it at 0.86-0.98 on ones that do not.
export const RECALL_MEMORY_DESCRIPTION =
  "The assistant has a long-term memory of its past conversations with this user: decisions, facts about the user's systems, earlier work and its history.";
export const RECALL_QUERY_INSTRUCTIONS =
  RECALL_MEMORY_DESCRIPTION +
  " Which search of that memory would find what helps most with the current task right now? Choose skip only when nothing from earlier conversations could help.";
export const SKIP_DESCRIPTION = "No search: the current task needs nothing from earlier conversations.";
/** The fixed question texts of the query Choice (hashed into the decision log's versions). */
export const QUERY_QUESTION_TEXTS = [RECALL_QUERY_INSTRUCTIONS, SKIP_DESCRIPTION, "Search for: "];
const MAX_QUERY_OPTION_CHARS = 600;
const MAX_DERIVATIONS = 6;

/** The message first, then topic derivations, then reasoning; duplicates (by normalized text) dropped. */
export function buildQueryCandidates(input: {
  message: string;
  derivations?: string[];
  reasoning?: string | null;
}): QueryCandidate[] {
  const out: QueryCandidate[] = [];
  const seen = new Set<string>();
  const add = (text: string | null | undefined, source: QueryCandidate["source"]) => {
    const t = (text ?? "").trim();
    if (!t) return;
    const capped = t.length > MAX_QUERY_OPTION_CHARS ? t.slice(-MAX_QUERY_OPTION_CHARS) : t;
    const norm = capped.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push({ key: `q${out.length}`, text: capped, source });
  };
  add(input.message, "message");
  for (const d of (input.derivations ?? []).slice(0, MAX_DERIVATIONS)) add(d, "topic");
  add(input.reasoning, "reasoning");
  return out;
}

type ChoiceQuestion = { type: "choice"; instructions: string; criteria: Record<string, string> };

/** The same Choice twice: options in candidate order with skip last, and fully reversed. */
export function buildQueryChoiceQuestions(candidates: QueryCandidate[]): { fwd: ChoiceQuestion; rev: ChoiceQuestion } {
  const options: Array<[string, string]> = [
    ...candidates.map((c): [string, string] => [c.key, `Search for: ${c.text}`]),
    ["skip", SKIP_DESCRIPTION],
  ];
  const q = (entries: Array<[string, string]>): ChoiceQuestion => ({
    type: "choice",
    instructions: RECALL_QUERY_INSTRUCTIONS,
    criteria: Object.fromEntries(entries),
  });
  return { fwd: q(options), rev: q([...options].reverse()) };
}

function readProbabilities(answer: SystemOneAnswer | undefined, keys: string[]): Record<string, number> {
  const p = answer?.probabilities;
  if (!p || typeof p !== "object") throw new Error("Jev query choice has no probabilities");
  const out: Record<string, number> = {};
  for (const k of keys) {
    const v = (p as Record<string, unknown>)[k];
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`Jev query choice is missing option ${k}`);
    out[k] = v;
  }
  return out;
}

export type QueryChoice = {
  /** The chosen candidate, or null for skip. */
  choice: QueryCandidate | null;
  /** Each option's probability, averaged over both option orders. */
  probabilities: Record<string, number>;
  /** The two orders' vectors as answered (options forward with skip last, and reversed). */
  forward: Record<string, number>;
  reversed: Record<string, number>;
  model: string | null;
  requests: number;
  inputTokens: number;
  elapsedMs: number;
};

/**
 * Asks the query Choice both ways round over the firing's state; skip only when the averaged
 * p(skip) >= gate.skipAbove, else the best search option. Throws on any failure (caller falls back
 * to the message).
 */
export async function chooseRecallQuery(
  gate: ResolvedJevRecallGate,
  state: string,
  candidates: QueryCandidate[],
  deps: JevDeps = {}
): Promise<QueryChoice> {
  if (candidates.length === 0) throw new Error("no query candidates");
  const keys = [...candidates.map((c) => c.key), "skip"];
  const questions = buildQueryChoiceQuestions(candidates);
  const reply = await askSystemOne(gate, state, questions, deps);
  const fwd = readProbabilities(reply.answers.fwd, keys);
  const rev = readProbabilities(reply.answers.rev, keys);
  const probabilities = Object.fromEntries(keys.map((k) => [k, (fwd[k] + rev[k]) / 2]));
  const skip = probabilities.skip >= gate.skipAbove;
  // Otherwise the highest-averaged search option; ties keep candidate order (the message first).
  let best = candidates[0].key;
  for (const c of candidates) if (probabilities[c.key] > probabilities[best]) best = c.key;
  return {
    choice: skip ? null : (candidates.find((c) => c.key === best) ?? null),
    probabilities,
    forward: fwd,
    reversed: rev,
    model: reply.model,
    requests: reply.requests,
    inputTokens: reply.inputTokens,
    elapsedMs: reply.elapsedMs,
  };
}
