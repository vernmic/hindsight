// Jev recall gate (12-20 design item 2; Vern 12-22: default on).
//
// Recall used to inject the server's top `recallTopK` memories whether or not any of them
// helps the turn. With the gate on, recall fetches a wider pool and asks Jev (a System One
// decision model) one Noul per memory, all in one batch over one state: would showing this
// memory to the assistant doing the current task help it, rather than distract it. Only the
// memories at or above the threshold are injected, best first, up to `maxMemories`: several,
// one, or none. The server's own ranking then only has to get a useful memory into the pool.
//
// Wire shape: the same per-candidate Noul Hindsight's decision reranker sends (a question's
// instructions carry the task and the memory; the state carries what is being worked on), on
// the same gateway route (`<baseUrl>/v1/systemone`). Requests are kept under ~30,000 bytes so
// the gateway does not switch to its slower long-context mode. Every decision is appended to
// a JSONL log so the threshold can be refit from real turns.
//
// Failure never costs a turn its memories: any Jev error falls back to the server order
// (`recallTopK`), and the log records why.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type JevRecallGateOptions = {
  /** Default true. */
  enabled?: boolean;
  /** Default: the OPENROUTER_API_KEY environment variable of the gateway process. */
  apiKey?: string;
  /** Default https://openrouter.ai/api (System One route `/v1/systemone`). */
  baseUrl?: string;
  /** Default typesafe/jev-1.13. */
  model?: string;
  /** Lowest Noul a memory needs to be injected. Default 0.5. */
  threshold?: number;
  /** Most memories injected. Default 5. */
  maxMemories?: number;
  /** Most pool memories judged. Default 30. */
  maxCandidates?: number;
  /** Recall token budget for the pool (replaces recallMaxTokens while the gate is on). Default 4096. */
  poolMaxTokens?: number;
  /** Jev request timeout. Default 4000 ms. */
  timeoutMs?: number;
  /** Decision log (JSONL). Default <state>/hindsight-jev-recall.jsonl. */
  logPath?: string;
  /** Jev also chooses the recall query (message, topic derivations, reasoning, or skip). Default true. */
  chooseQuery?: boolean;
};

export type ResolvedJevRecallGate = Required<Omit<JevRecallGateOptions, "apiKey" | "logPath">> & {
  apiKey: string | null;
  logPath: string | null;
};

export const JEV_RECALL_QUESTION =
  "Showing this memory to the assistant working on the current task would help it, rather than distract it.";

export const JEV_RECALL_DEFAULTS = {
  baseUrl: "https://openrouter.ai/api",
  model: "typesafe/jev-1.13",
  threshold: 0.5,
  maxMemories: 5,
  maxCandidates: 30,
  poolMaxTokens: 4096,
  timeoutMs: 4000,
} as const;

/** Most bytes of one request's JSON body before it is split (gateway long-context switch ~32,000). */
export const MAX_REQUEST_BYTES = 30_000;
/** A memory longer than this is cut before it is asked about. */
export const MAX_MEMORY_CHARS = 4_000;
const MAX_TASK_CHARS = 4_000;
const MAX_CONTEXT_CHARS = 6_000;

const num = (v: unknown, ok: (n: number) => boolean, d: number) =>
  typeof v === "number" && Number.isFinite(v) && ok(v) ? v : d;

/** Plugin config block -> resolved gate. Absent block or absent `enabled` = on. */
export function resolveJevRecallGate(
  raw: JevRecallGateOptions | undefined,
  env: Record<string, string | undefined> = process.env,
  defaultLogPath: string | null = null
): ResolvedJevRecallGate {
  const o = raw && typeof raw === "object" ? raw : {};
  const key = typeof o.apiKey === "string" && o.apiKey.trim() ? o.apiKey.trim() : env.OPENROUTER_API_KEY?.trim();
  return {
    enabled: o.enabled !== false,
    apiKey: key || null,
    baseUrl: (typeof o.baseUrl === "string" && o.baseUrl.trim() ? o.baseUrl.trim() : JEV_RECALL_DEFAULTS.baseUrl).replace(/\/+$/, ""),
    model: typeof o.model === "string" && o.model.trim() ? o.model.trim() : JEV_RECALL_DEFAULTS.model,
    threshold: num(o.threshold, (n) => n >= 0 && n <= 1, JEV_RECALL_DEFAULTS.threshold),
    maxMemories: Math.floor(num(o.maxMemories, (n) => n >= 1, JEV_RECALL_DEFAULTS.maxMemories)),
    maxCandidates: Math.floor(num(o.maxCandidates, (n) => n >= 1, JEV_RECALL_DEFAULTS.maxCandidates)),
    poolMaxTokens: Math.floor(num(o.poolMaxTokens, (n) => n >= 256, JEV_RECALL_DEFAULTS.poolMaxTokens)),
    timeoutMs: Math.floor(num(o.timeoutMs, (n) => n >= 100, JEV_RECALL_DEFAULTS.timeoutMs)),
    logPath: typeof o.logPath === "string" && o.logPath.trim() ? o.logPath.trim() : defaultLogPath,
    chooseQuery: o.chooseQuery !== false,
  };
}

/** The gate runs only when it is on and has a credential. */
export function jevRecallGateActive(gate: ResolvedJevRecallGate | undefined): gate is ResolvedJevRecallGate {
  return Boolean(gate && gate.enabled && gate.apiKey);
}

const cap = (text: string, n: number) => (text.length > n ? text.slice(0, n) : text);

/** The shared state: what the assistant is working on now, and the recent turns around it. */
export function buildJevRecallState(task: string, context: string | null | undefined): string {
  const t = cap(task.trim(), MAX_TASK_CHARS);
  const c = context ? cap(context.trim(), MAX_CONTEXT_CHARS) : "";
  return c && c !== t ? `Current task:\n${t}\n\nRecent conversation:\n${c}` : `Current task:\n${t}`;
}

/** Any System One question (Noul, Choice, ...): the wire object, passed through untouched. */
export type SystemOneQuestion = { type: string; instructions: unknown; criteria?: unknown };
type Question = { type: "noul"; instructions: { task: string; memory: string } };

/** One Noul per memory, keyed m0, m1, ... in pool order; the memory rides in its own question. */
export function buildJevRecallQuestions(memories: string[]): Record<string, Question> {
  const out: Record<string, Question> = {};
  memories.forEach((text, i) => {
    out[`m${i}`] = { type: "noul", instructions: { task: JEV_RECALL_QUESTION, memory: cap(text, MAX_MEMORY_CHARS) } };
  });
  return out;
}

/** Questions grouped so each request body stays under `maxBytes`; never an empty group. */
export function splitJevRequests<Q extends SystemOneQuestion>(
  model: string,
  state: string,
  questions: Record<string, Q>,
  maxBytes = MAX_REQUEST_BYTES
): Array<Record<string, Q>> {
  const base = Buffer.byteLength(JSON.stringify({ model, state, questions: {} }), "utf8");
  const groups: Array<Record<string, Q>> = [];
  let current: Record<string, Q> = {};
  let used = base;
  for (const [key, q] of Object.entries(questions)) {
    const size = Buffer.byteLength(JSON.stringify({ [key]: q }), "utf8");
    if (Object.keys(current).length && used + size > maxBytes) {
      groups.push(current);
      current = {};
      used = base;
    }
    current[key] = q;
    used += size;
  }
  if (Object.keys(current).length) groups.push(current);
  return groups;
}

/** A System One answer as the gateway returns it (Noul: `noul`; Choice: `choice` + `probabilities`). */
export type SystemOneAnswer = { type?: string; noul?: unknown; choice?: unknown; probabilities?: unknown };

export type SystemOneReply = {
  answers: Record<string, SystemOneAnswer>;
  model: string | null;
  requests: number;
  inputTokens: number;
  elapsedMs: number;
};

export type JevDeps = { fetch?: typeof fetch; signal?: AbortSignal };

/**
 * The one Jev client: asks `questions` over one `state` on `<baseUrl>/v1/systemone`, split into
 * requests under MAX_REQUEST_BYTES and sent in parallel, all under the gate's timeout. Throws on
 * any transport, status or envelope failure, so every caller can fall back.
 */
export async function askSystemOne(
  gate: ResolvedJevRecallGate,
  state: string,
  questions: Record<string, SystemOneQuestion>,
  deps: JevDeps = {}
): Promise<SystemOneReply> {
  if (!gate.apiKey) throw new Error("no Jev credential");
  const doFetch = deps.fetch ?? fetch;
  const groups = splitJevRequests(gate.model, state, questions);
  const started = Date.now();
  const timeout = AbortSignal.timeout(gate.timeoutMs);
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
  const replies = await Promise.all(
    groups.map(async (group) => {
      const resp = await doFetch(`${gate.baseUrl}/v1/systemone`, {
        method: "POST",
        headers: { Authorization: `Bearer ${gate.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: gate.model, state, questions: group }),
        signal,
      });
      if (!resp.ok) throw new Error(`Jev HTTP ${resp.status}`);
      const payload = JSON.parse(await resp.text());
      // A gateway can return 200 with an error object in the body.
      if (!payload || typeof payload !== "object" || payload.error || !payload.answers) {
        throw new Error("Jev reply has no answers");
      }
      return payload as { answers: Record<string, SystemOneAnswer>; model?: string; usage?: { input_tokens?: number } };
    })
  );
  const answers: Record<string, SystemOneAnswer> = {};
  let inputTokens = 0;
  let model: string | null = null;
  for (const reply of replies) {
    inputTokens += Number(reply.usage?.input_tokens) || 0;
    model = model ?? (typeof reply.model === "string" ? reply.model : null);
    Object.assign(answers, reply.answers);
  }
  return { answers, model, requests: groups.length, inputTokens, elapsedMs: Date.now() - started };
}

/** Each key's Noul in [0, 1], or null when unanswered or malformed. */
export function readNouls(answers: Record<string, SystemOneAnswer>, keys: string[]): Array<number | null> {
  return keys.map((key) => {
    const v = answers[key]?.noul;
    return typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null;
  });
}

export type JevJudgement = {
  nouls: Array<number | null>;
  model: string | null;
  requests: number;
  inputTokens: number;
  elapsedMs: number;
};

/** One Noul per memory over the task state; throws on failure (caller falls back). */
export async function judgeMemories(
  gate: ResolvedJevRecallGate,
  task: string,
  context: string | null | undefined,
  memories: string[],
  deps: JevDeps = {}
): Promise<JevJudgement> {
  const questions = buildJevRecallQuestions(memories);
  const reply = await askSystemOne(gate, buildJevRecallState(task, context), questions, deps);
  const nouls = readNouls(reply.answers, Object.keys(questions));
  if (nouls.every((n) => n === null)) throw new Error("Jev answered none of the memories");
  return { nouls, model: reply.model, requests: reply.requests, inputTokens: reply.inputTokens, elapsedMs: reply.elapsedMs };
}

/** Pool indices at or above the threshold, best first (ties keep pool order), at most `max`. */
/** Word overlap at or above which two memories count as the same fact (12-22 OC2: the bank held
    the watchdog fact four times and all four were kept). */
export const NEAR_DUPLICATE_OVERLAP = 0.7;

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
}

/** Share of the smaller word set that the other one also has. */
export function wordOverlap(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / Math.min(x.size, y.size);
}

/** Pool indices at or above the threshold, best first (ties keep pool order), at most `max`.
 *  With `texts`, a memory repeating one already kept (word overlap >= NEAR_DUPLICATE_OVERLAP) is
 *  skipped, so the cap fills with distinct facts. */
export function selectByNoul(
  nouls: Array<number | null>,
  threshold: number,
  max: number,
  texts?: string[]
): number[] {
  const ranked = nouls
    .map((n, i) => ({ n, i }))
    .filter((x): x is { n: number; i: number } => x.n !== null && x.n >= threshold)
    .sort((a, b) => b.n - a.n || a.i - b.i);
  const kept: number[] = [];
  for (const { i } of ranked) {
    if (kept.length >= max) break;
    if (texts && kept.some((k) => wordOverlap(texts[k] ?? "", texts[i] ?? "") >= NEAR_DUPLICATE_OVERLAP)) continue;
    kept.push(i);
  }
  return kept;
}

/** Hindsight's dedup question (decision_rerank_interface DEDUP_INSTRUCTIONS / REPEAT_ABOVE). */
export const REPEAT_INSTRUCTIONS = "Memory B is a repeat of Memory A.";
export const REPEAT_ABOVE = 0.5;

/**
 * The selection with repeats removed by Jev: the best memories at or above the threshold (up to
 * twice `max`) are asked pairwise, better one as Memory A, in one request; a memory Jev calls a
 * repeat of one already kept is skipped. Word overlap could not tell paraphrases from distinct
 * facts (OC2 12-22: four paraphrases of one fact overlapped 0.38-0.62). On any Jev failure the
 * word-overlap selection stands.
 */
export async function selectDistinct(
  gate: ResolvedJevRecallGate,
  state: string,
  nouls: Array<number | null>,
  texts: string[],
  deps: JevDeps = {}
): Promise<{ picked: number[]; repeats: number[]; asked: number }> {
  const ranked = selectByNoul(nouls, gate.threshold, gate.maxMemories * 2);
  if (ranked.length < 2) return { picked: ranked.slice(0, gate.maxMemories), repeats: [], asked: 0 };
  const questions: Record<string, SystemOneQuestion> = {};
  for (let a = 0; a < ranked.length; a++) {
    for (let b = a + 1; b < ranked.length; b++) {
      questions[`r${ranked[a]}_${ranked[b]}`] = {
        type: "noul",
        instructions: {
          task: REPEAT_INSTRUCTIONS,
          memory_a: (texts[ranked[a]] ?? "").slice(0, MAX_MEMORY_CHARS),
          memory_b: (texts[ranked[b]] ?? "").slice(0, MAX_MEMORY_CHARS),
        },
      } as SystemOneQuestion;
    }
  }
  try {
    const reply = await askSystemOne(gate, state, questions, deps);
    const picked: number[] = [];
    const repeats: number[] = [];
    for (const i of ranked) {
      if (picked.length >= gate.maxMemories) break;
      const repeat = picked.some((k) => (readNouls(reply.answers, [`r${k}_${i}`])[0] ?? 0) >= REPEAT_ABOVE);
      if (repeat) repeats.push(i);
      else picked.push(i);
    }
    return { picked, repeats, asked: Object.keys(questions).length };
  } catch {
    return { picked: selectByNoul(nouls, gate.threshold, gate.maxMemories, texts), repeats: [], asked: 0 };
  }
}

export type JevRecallDecision = {
  /** "select": the pool judgement; "query": the recall-query choice. Absent on old lines = select. */
  kind?: "select" | "query";
  at: string;
  bank: string;
  session?: string;
  queryHash: string;
  /** select: selected | none | fallback. query: chosen | skip | fallback. */
  outcome: "selected" | "none" | "fallback" | "chosen" | "skip";
  /** query only: what fired the recall ("turn-start" | "reasoning" | "every-build"). */
  trigger?: string;
  reason?: string;
  model?: string | null;
  threshold: number;
  elapsedMs?: number;
  requests?: number;
  inputTokens?: number;
  candidates: Array<{ id: string | null; noul: number | null; selected: boolean; source?: string }>;
};

/** Appends one decision line; never throws (logging must not cost the turn). */
export function logJevRecallDecision(path: string | null, decision: JevRecallDecision, warn?: (m: string) => void): void {
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(decision) + "\n", "utf8");
  } catch (err) {
    warn?.(`jev recall gate: decision log write failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
