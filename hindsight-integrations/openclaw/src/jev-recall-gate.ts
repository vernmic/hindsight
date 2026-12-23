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

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type JevRecallGateOptions = {
  /** Default true. */
  enabled?: boolean;
  /** Default: the OPENROUTER_API_KEY environment variable of the gateway process. */
  apiKey?: string;
  /** Default https://openrouter.ai/api (System One route `/v1/systemone`). */
  baseUrl?: string;
  /** Default typesafe/jev-1.16-20261216 (12-22 OC2 and audit: sharper on vague turns, query choice and repeats; half the price of 1.13). */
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
  /** The query choice skips only when the averaged p(skip) is at or above this. Default 0.7. */
  skipAbove?: number;
  /** One Jev time budget per recall firing, shared by the query choice, the gate and the repeat
      check; each phase gets what is left (and at most timeoutMs). Default 4000 ms. */
  turnBudgetMs?: number;
  /** Model asked the select step's questions in parallel, never awaited, logged only (kind
      "shadow"). Empty string disables. Default typesafe/jev-1.13 (the previous model, kept for the threshold refit). */
  shadowModel?: string;
};

export type ResolvedJevRecallGate = Required<Omit<JevRecallGateOptions, "apiKey" | "logPath">> & {
  apiKey: string | null;
  logPath: string | null;
};

export const JEV_RECALL_QUESTION =
  "Showing this memory to the assistant working on the current task would help it, rather than distract it.";

export const JEV_RECALL_DEFAULTS = {
  baseUrl: "https://openrouter.ai/api",
  model: "typesafe/jev-1.16-20261216",
  threshold: 0.5,
  maxMemories: 5,
  maxCandidates: 30,
  poolMaxTokens: 4096,
  timeoutMs: 4000,
  skipAbove: 0.7,
  turnBudgetMs: 4000,
  shadowModel: "typesafe/jev-1.13",
} as const;

/** Most bytes of one request's JSON body before it is split (gateway long-context switch ~32,000). */
export const MAX_REQUEST_BYTES = 30_000;
/** A memory longer than this is cut before it is asked about. */
export const MAX_MEMORY_CHARS = 4_000;
const MAX_TASK_CHARS = 4_000;
/** Recent conversation in the state: the last 2 exchanges, about 3,000 chars, newest kept (12-22 A4/B1). */
export const RECENT_EXCHANGES = 2;
export const RECENT_MAX_CHARS = 3_000;
/** Tail of the assistant's reasoning shown on a reasoning-triggered recall. */
export const MAX_REASONING_CHARS = 1_500;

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
    skipAbove: num(o.skipAbove, (n) => n >= 0 && n <= 1, JEV_RECALL_DEFAULTS.skipAbove),
    turnBudgetMs: Math.floor(num(o.turnBudgetMs, (n) => n >= 100, JEV_RECALL_DEFAULTS.turnBudgetMs)),
    shadowModel: typeof o.shadowModel === "string" ? o.shadowModel.trim() : JEV_RECALL_DEFAULTS.shadowModel,
  };
}

/** The gate runs only when it is on and has a credential. */
export function jevRecallGateActive(gate: ResolvedJevRecallGate | undefined): gate is ResolvedJevRecallGate {
  return Boolean(gate && gate.enabled && gate.apiKey);
}

const cap = (text: string, n: number) => (text.length > n ? text.slice(0, n) : text);

/** First 16 hex chars of sha256: state, text and question hashes in the decision log. */
export const sha16 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** A fresh id shared by every log line of one recall firing. */
export const newTurnId = () => randomBytes(8).toString("hex");

const DAY_MS = 86_400_000;

/** YYYY-MM-DD in UTC. */
export const utcDay = (d: Date) => d.toISOString().slice(0, 10);

const collapse = (s: string) => s.trim().replace(/\s+/g, " ");

/** One cleaned conversation message (text blocks only, envelopes and injected memories removed). */
export type ConversationEntry = { role: "user" | "assistant"; text: string };

/**
 * The last `exchanges` exchanges before (and around) the current message, newest kept: messages
 * are taken newest first until the budget runs out, so the cut falls at the oldest end and the
 * message it lands in keeps its tail (a long assistant turn is cut from its start). A user message
 * equal to the current one is left out; the state shows it once as the task.
 */
export function recentConversation(
  entries: ConversationEntry[],
  current: string,
  opts: { exchanges?: number; maxChars?: number } = {}
): { text: string; truncated: boolean } {
  const exchanges = opts.exchanges ?? RECENT_EXCHANGES;
  const maxChars = opts.maxChars ?? RECENT_MAX_CHARS;
  const cur = collapse(current);
  const newestFirst: ConversationEntry[] = [];
  let users = 0;
  for (let i = entries.length - 1; i >= 0 && users < exchanges; i--) {
    const e = entries[i];
    const text = (e?.text ?? "").trim();
    if (!text || (e.role !== "user" && e.role !== "assistant")) continue;
    if (e.role === "user" && collapse(text) === cur) continue;
    newestFirst.push({ role: e.role, text });
    if (e.role === "user") users++;
  }
  const lines: string[] = [];
  let left = maxChars;
  let truncated = false;
  for (const e of newestFirst) {
    const line = `${e.role}: ${e.text}`;
    const cost = line.length + (lines.length ? 1 : 0);
    if (cost <= left) {
      lines.unshift(line);
      left -= cost;
      continue;
    }
    truncated = true;
    const room = left - (lines.length ? 1 : 0) - `${e.role}: ...`.length;
    if (room >= 40) lines.unshift(`${e.role}: ...${e.text.slice(e.text.length - room)}`);
    break;
  }
  return { text: lines.join("\n"), truncated };
}

/** The one state a firing sends to every Jev phase (query choice, gate, repeat check). */
export type JevState = { text: string; length: number; truncated: boolean; hash: string };

/**
 * Today's date (UTC) once, the current task, on a reasoning-triggered recall the reasoning tail,
 * and the recent conversation. Memories carry relative ages, never raw dates (12-22 B2, E6).
 */
export function buildJevRecallState(input: {
  task: string;
  recent?: { text: string; truncated: boolean } | null;
  reasoning?: string | null;
  now?: Date;
}): JevState {
  const now = input.now ?? new Date();
  const task = input.task.trim();
  let truncated = task.length > MAX_TASK_CHARS || Boolean(input.recent?.truncated);
  const parts = [`Today's date: ${utcDay(now)}`, `Current task:\n${cap(task, MAX_TASK_CHARS)}`];
  const reasoning = input.reasoning?.trim();
  if (reasoning) {
    const tail = reasoning.length > MAX_REASONING_CHARS ? `...${reasoning.slice(-MAX_REASONING_CHARS)}` : reasoning;
    if (tail !== reasoning) truncated = true;
    parts.push(`Current step (assistant reasoning):\n${tail}`);
  }
  if (input.recent?.text) parts.push(`Recent conversation:\n${input.recent.text}`);
  const text = parts.join("\n\n");
  return { text, length: text.length, truncated, hash: sha16(text) };
}

/** The date fields a memory may carry (Hindsight RecallResult). */
export type DatedMemory = { occurred_start?: string | null; mentioned_at?: string | null };

function parseDate(v: unknown): Date | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** When a memory was stored: occurred_start, else mentioned_at; null when neither parses. */
export function storedAt(m: DatedMemory): Date | null {
  return parseDate(m.occurred_start) ?? parseDate(m.mentioned_at);
}

/** Whole UTC calendar days from the memory's date to `now` (0 = today, never negative); null if unknown. */
export function memoryAgeDays(m: DatedMemory, now: Date = new Date()): number | null {
  const d = storedAt(m);
  if (!d) return null;
  const day = (x: Date) => Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate());
  return Math.max(0, Math.round((day(now) - day(d)) / DAY_MS));
}

/** "Stored 3 days ago: " (code-computed, so the model never compares dates); "" when unknown. */
export function memoryAgePrefix(days: number | null): string {
  if (days === null) return "";
  if (days === 0) return "Stored today: ";
  return days === 1 ? "Stored 1 day ago: " : `Stored ${days} days ago: `;
}

/** A memory's text as Jev sees it: the age prefix, then the text. */
export function memoryForJev(text: string, ageDays: number | null): string {
  return memoryAgePrefix(ageDays) + text;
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
  /** Requests sent, retries included. */
  requests: number;
  inputTokens: number;
  elapsedMs: number;
  /** Split groups that failed after any retry; their questions are absent from `answers`. */
  failedGroups: number;
  retries: number;
  /** Status and error_type of each failed group (no bodies, no headers). */
  errors: Array<{ status: number | null; errorType: string | null }>;
};

/**
 * A Jev failure with what routing needs (P01 C-42/C-48): the HTTP status and the gateway's
 * error_type. Never carries the body, headers or key.
 */
export class JevError extends Error {
  readonly status: number | null;
  readonly errorType: string | null;
  readonly retryAfterMs: number | null;
  retried = false;
  constructor(message: string, info: { status?: number | null; errorType?: string | null; retryAfterMs?: number | null } = {}) {
    super(message);
    this.name = "JevError";
    this.status = info.status ?? null;
    this.errorType = info.errorType ?? null;
    this.retryAfterMs = info.retryAfterMs ?? null;
  }
}

/** Status and error_type of any error, for decision-log lines. */
export function jevErrorInfo(err: unknown): { status: number | null; errorType: string | null } {
  return err instanceof JevError ? { status: err.status, errorType: err.errorType } : { status: null, errorType: null };
}

/**
 * One Jev time budget per recall firing (12-22 B5: three phases used to wait 4 s each). Only time
 * spent waiting on Jev is charged; each phase may use what is left.
 */
export class JevTurnBudget {
  private spent = 0;
  constructor(readonly totalMs: number) {}
  remainingMs(): number {
    return Math.max(0, this.totalMs - this.spent);
  }
  spend(ms: number): void {
    this.spent += Math.max(0, ms);
  }
}

export type JevDeps = {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** The firing's shared budget; absent = each call gets `timeoutMs` (the shadow model). */
  budget?: JevTurnBudget;
  /** Test seam for the retry wait. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

/** A phase shorter than this is not started. */
const MIN_PHASE_MS = 100;
/** A retry is sent only if at least this much of the phase is left after the wait. */
export const MIN_RETRY_LEFT_MS = 1000;
/** Wait before the retry when the reply names none. */
export const DEFAULT_RETRY_WAIT_MS = 250;

/** error_type values that mean "try again" (P01 C-42 rows 429/500-503/529, C-48). */
const TRANSIENT_ERROR_TYPES = new Set([
  "rate_limit_exceeded",
  "provider_overloaded",
  "provider_unavailable",
  "overloaded",
  "overloaded_error",
  "timeout",
  "request_timeout",
  "server_error",
]);

/** One retry only on 408, 429 and 5xx (524 and 529 included), or a transient error_type on a
    non-4xx reply; never on any other 4xx (P01 C-42: fix the request, it will stay wrong). */
export function isRetryableJevError(err: unknown): boolean {
  if (!(err instanceof JevError)) return false;
  const s = err.status;
  if (s === 408 || s === 429 || (s !== null && s >= 500 && s <= 599)) return true;
  if (s !== null && s >= 400 && s <= 499) return false;
  return err.errorType !== null && TRANSIENT_ERROR_TYPES.has(err.errorType);
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const a = text.indexOf("{");
    const b = text.lastIndexOf("}");
    if (a < 0 || b <= a) return null;
    try {
      return JSON.parse(text.slice(a, b + 1));
    } catch {
      return null;
    }
  }
}

/**
 * The gateway's error_type from an error body. OpenRouter nests the provider's error inside
 * `error.message` as a JSON string, so that is parsed too. Only a plain identifier is returned.
 */
export function parseJevErrorType(body: unknown): string | null {
  const visit = (o: unknown, depth: number): string | null => {
    if (depth > 4 || o === null || o === undefined) return null;
    if (typeof o === "string") return visit(tryJson(o), depth + 1);
    if (typeof o !== "object") return null;
    const r = o as Record<string, unknown>;
    for (const k of ["error_type", "errorType"]) if (typeof r[k] === "string") return r[k] as string;
    for (const k of ["error", "metadata", "message", "raw"]) {
      const got = visit(r[k], depth + 1);
      if (got) return got;
    }
    return null;
  };
  const t = visit(body, 0);
  return t && /^[A-Za-z0-9_.:-]{1,64}$/.test(t) ? t : null;
}

/** Retry-After (seconds or an HTTP date) or retry-after-ms, in ms; null when absent. */
export function parseRetryAfter(headers: Headers | undefined, now = Date.now()): number | null {
  if (!headers) return null;
  const ms = headers.get("retry-after-ms");
  if (ms && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const v = headers.get("retry-after");
  if (!v) return null;
  if (/^\s*\d+(\.\d+)?\s*$/.test(v)) return Math.max(0, Number(v) * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

const abortableSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

type GroupReply = { answers: Record<string, SystemOneAnswer>; model?: string; usage?: { input_tokens?: number } };

/**
 * The one Jev client: asks `questions` over one `state` on `<baseUrl>/v1/systemone`, split into
 * requests under MAX_REQUEST_BYTES and sent in parallel. The phase is bounded by what is left of
 * the firing's budget (and `timeoutMs`). A group whose reply is retryable is sent once more,
 * honouring Retry-After, when at least MIN_RETRY_LEFT_MS would be left. Groups that succeed are
 * kept when others fail (their questions are unanswered); throws only when every group failed,
 * with the status and error_type of the first failure.
 */
export async function askSystemOne(
  gate: ResolvedJevRecallGate,
  state: string,
  questions: Record<string, SystemOneQuestion>,
  deps: JevDeps = {}
): Promise<SystemOneReply> {
  if (!gate.apiKey) throw new JevError("no Jev credential");
  const allowed = Math.min(gate.timeoutMs, deps.budget ? deps.budget.remainingMs() : gate.timeoutMs);
  if (allowed < MIN_PHASE_MS) throw new JevError("Jev turn budget spent");
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? abortableSleep;
  const groups = splitJevRequests(gate.model, state, questions);
  const started = Date.now();
  const endsAt = started + allowed;
  const timeout = AbortSignal.timeout(allowed);
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
  let sent = 0;
  let retries = 0;

  const postOnce = async (group: Record<string, SystemOneQuestion>): Promise<GroupReply> => {
    sent++;
    const resp = await doFetch(`${gate.baseUrl}/v1/systemone`, {
      method: "POST",
      headers: { Authorization: `Bearer ${gate.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: gate.model, state, questions: group }),
      signal,
    });
    const text = await resp.text();
    const retryAfterMs = parseRetryAfter(resp.headers);
    if (!resp.ok) {
      const errorType = parseJevErrorType(text);
      throw new JevError(`Jev HTTP ${resp.status}${errorType ? ` (${errorType})` : ""}`, {
        status: resp.status,
        errorType,
        retryAfterMs,
      });
    }
    const payload = tryJson(text) as Record<string, unknown> | null;
    // A gateway can return 200 with an error object in the body (P01 C-48).
    if (!payload || typeof payload !== "object" || payload.error || !payload.answers) {
      const errorType = payload && typeof payload === "object" && payload.error ? parseJevErrorType(payload) : null;
      throw new JevError(`Jev reply has no answers${errorType ? ` (${errorType})` : ""}`, {
        status: resp.status,
        errorType,
        retryAfterMs,
      });
    }
    return payload as GroupReply;
  };

  const askGroup = async (group: Record<string, SystemOneQuestion>): Promise<GroupReply> => {
    try {
      return await postOnce(group);
    } catch (err) {
      if (!isRetryableJevError(err)) throw err;
      const wait = (err as JevError).retryAfterMs ?? DEFAULT_RETRY_WAIT_MS;
      if (endsAt - Date.now() - wait < MIN_RETRY_LEFT_MS) throw err;
      await sleep(wait, signal);
      retries++;
      try {
        return await postOnce(group);
      } catch (again) {
        if (again instanceof JevError) again.retried = true;
        throw again;
      }
    }
  };

  try {
    const settled = await Promise.allSettled(groups.map(askGroup));
    const replies: GroupReply[] = [];
    const failures: unknown[] = [];
    for (const s of settled) {
      if (s.status === "fulfilled") replies.push(s.value);
      else failures.push(s.reason);
    }
    if (replies.length === 0) throw failures[0];
    const answers: Record<string, SystemOneAnswer> = {};
    let inputTokens = 0;
    let model: string | null = null;
    for (const reply of replies) {
      inputTokens += Number(reply.usage?.input_tokens) || 0;
      model = model ?? (typeof reply.model === "string" ? reply.model : null);
      if (reply.answers && typeof reply.answers === "object") Object.assign(answers, reply.answers);
    }
    return {
      answers,
      model,
      requests: sent,
      inputTokens,
      elapsedMs: Date.now() - started,
      failedGroups: failures.length,
      retries,
      errors: failures.map(jevErrorInfo),
    };
  } finally {
    deps.budget?.spend(Date.now() - started);
  }
}

/** Each key's Noul in [0, 1], or null when unanswered, malformed or out of range (never clamped). */
export function readNouls(answers: Record<string, SystemOneAnswer>, keys: string[]): Array<number | null> {
  return keys.map((key) => {
    const v = answers[key]?.noul;
    return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
  });
}

/** How many answers are null. */
export function countUnanswered(values: Array<number | null>): number {
  return values.filter((v) => v === null).length;
}

export type JevJudgement = {
  nouls: Array<number | null>;
  model: string | null;
  requests: number;
  inputTokens: number;
  elapsedMs: number;
  unanswered: number;
  failedGroups: number;
  retries: number;
  errors: Array<{ status: number | null; errorType: string | null }>;
};

/** One Noul per memory (as shown to Jev, age prefix included) over the firing's state; throws
    when no memory was answered (caller falls back). */
export async function judgeMemories(
  gate: ResolvedJevRecallGate,
  state: string,
  memories: string[],
  deps: JevDeps = {}
): Promise<JevJudgement> {
  const questions = buildJevRecallQuestions(memories);
  const reply = await askSystemOne(gate, state, questions, deps);
  const nouls = readNouls(reply.answers, Object.keys(questions));
  if (nouls.every((n) => n === null)) throw new JevError("Jev answered none of the memories");
  return {
    nouls,
    model: reply.model,
    requests: reply.requests,
    inputTokens: reply.inputTokens,
    elapsedMs: reply.elapsedMs,
    unanswered: countUnanswered(nouls),
    failedGroups: reply.failedGroups,
    retries: reply.retries,
    errors: reply.errors,
  };
}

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

/** The repeat question (12-22 C5: 36/36 on the synthetic set; catches subsets and caveat-less
    copies that "Memory B is a repeat of Memory A." missed). */
// Measured 12-22 (6 pairs x 3 wordings x 3 states, 2 runs, jev-1.13): over the task state, "adds nothing"
// scored unrelated pairs 0.40-0.69 and dropped distinct memories; over this task-free state the chosen wording
// scores unrelated 0.09-0.21, paraphrases 0.95, subsets 0.57-0.64. The repeat check never sees the task.
export const REPEAT_STATE = "Two memories from the assistant's long-term memory, compared for repetition.";
export const REPEAT_INSTRUCTIONS = "Memory B adds no information that Memory A does not already say.";
export const REPEAT_ABOVE = 0.5;

/** A pool memory as the repeat check sees it. */
export type RepeatMemory = {
  id: string;
  /** The raw text (exact-duplicate check, word-overlap fallback). */
  text: string;
  /** The text as Jev sees it (age prefix included). */
  shown: string;
  /** Stored calendar day (UTC YYYY-MM-DD) or null. */
  day: string | null;
  /** Fact type (RecallResult.type) or null. */
  type: string | null;
};

/** Why a pool memory was not injected: "below" | "cap" | "repeat:<id>" | "unanswered" | "duplicate-text". */
export type DropReason = string;

export type DistinctSelection = {
  picked: number[];
  /** Per pool index: null when injected, else why not. */
  drops: Array<DropReason | null>;
  repeats: Array<{ index: number; of: number }>;
  /** Pairs asked; pairs never asked because their day or fact type differ. */
  asked: number;
  guarded: number;
  duplicates: number;
  unanswered: number;
  requests: number;
  inputTokens: number;
  elapsedMs: number;
  model: string | null;
  /** Set when Jev failed and the word-overlap fallback decided. */
  fallbackReason: string | null;
  status: number | null;
  errorType: string | null;
};

/** Repeats are only possible between memories of the same stored day and fact type (the server's guard). */
const comparable = (a: RepeatMemory, b: RepeatMemory) => (a.day ?? null) === (b.day ?? null) && (a.type ?? null) === (b.type ?? null);

/**
 * The selection with repeats removed. Code first: exact text duplicates are dropped, and a pair
 * whose memories differ in stored day or fact type is never asked and never dropped as a repeat.
 * The best memories at or above the threshold (up to twice `max`) are then asked pairwise, better
 * one as Memory A, in one request; a memory Jev says adds nothing to one already kept is skipped.
 * On any Jev failure word overlap decides (same guards).
 */
export async function selectDistinct(
  gate: ResolvedJevRecallGate,
  state: string,
  nouls: Array<number | null>,
  memories: RepeatMemory[],
  deps: JevDeps = {}
): Promise<DistinctSelection> {
  const drops: Array<DropReason | null> = nouls.map((n) => (n === null ? "unanswered" : n < gate.threshold ? "below" : "cap"));
  const seen = new Set<string>();
  const ranked: number[] = [];
  let duplicates = 0;
  for (const i of selectByNoul(nouls, gate.threshold, Number.POSITIVE_INFINITY)) {
    const key = collapse(memories[i]?.text ?? "");
    if (seen.has(key)) {
      drops[i] = "duplicate-text";
      duplicates++;
      continue;
    }
    seen.add(key);
    ranked.push(i);
  }
  const considered = ranked.slice(0, gate.maxMemories * 2);
  const questions: Record<string, SystemOneQuestion> = {};
  let guarded = 0;
  for (let a = 0; a < considered.length; a++) {
    for (let b = a + 1; b < considered.length; b++) {
      const [ia, ib] = [considered[a], considered[b]];
      if (!comparable(memories[ia], memories[ib])) {
        guarded++;
        continue;
      }
      questions[`r${ia}_${ib}`] = {
        type: "noul",
        instructions: {
          task: REPEAT_INSTRUCTIONS,
          memory_a: (memories[ia]?.shown ?? "").slice(0, MAX_MEMORY_CHARS),
          memory_b: (memories[ib]?.shown ?? "").slice(0, MAX_MEMORY_CHARS),
        },
      } as SystemOneQuestion;
    }
  }
  const keys = Object.keys(questions);
  const out: DistinctSelection = {
    picked: [],
    drops,
    repeats: [],
    asked: keys.length,
    guarded,
    duplicates,
    unanswered: 0,
    requests: 0,
    inputTokens: 0,
    elapsedMs: 0,
    model: null,
    fallbackReason: null,
    status: null,
    errorType: null,
  };
  let answers: Record<string, SystemOneAnswer> | null = null;
  if (keys.length) {
    const started = Date.now();
    try {
      const reply = await askSystemOne(gate, state, questions, deps);
      answers = reply.answers;
      out.unanswered = countUnanswered(readNouls(answers, keys));
      out.requests = reply.requests;
      out.inputTokens = reply.inputTokens;
      out.model = reply.model;
    } catch (err) {
      out.fallbackReason = err instanceof Error ? err.message : String(err);
      Object.assign(out, jevErrorInfo(err));
    }
    out.elapsedMs = Date.now() - started;
  }
  const isRepeat = (k: number, i: number) =>
    answers
      ? (readNouls(answers, [`r${k}_${i}`])[0] ?? 0) >= REPEAT_ABOVE
      : out.fallbackReason !== null &&
        comparable(memories[k], memories[i]) &&
        wordOverlap(memories[k]?.text ?? "", memories[i]?.text ?? "") >= NEAR_DUPLICATE_OVERLAP;
  for (const i of considered) {
    if (out.picked.length >= gate.maxMemories) break;
    const of = out.picked.find((k) => isRepeat(k, i));
    if (of !== undefined) {
      drops[i] = `repeat:${memories[of]?.id ?? of}`;
      out.repeats.push({ index: i, of });
    } else {
      out.picked.push(i);
      drops[i] = null;
    }
  }
  return out;
}

/** One candidate on a decision line. Query lines: id, noul (averaged), selected, source. Select
    lines add textHash, ageDays, serverRank (position in its server pool), origin and dropReason. */
export type JevLoggedCandidate = {
  id: string | null;
  noul: number | null;
  /** Absent on shadow lines (the shadow never selects). */
  selected?: boolean;
  source?: string;
  textHash?: string;
  ageDays?: number | null;
  serverRank?: number | null;
  origin?: string;
  dropReason?: DropReason | null;
};

export type JevRecallDecision = {
  /** "query": the recall-query choice; "select": the pool judgement; "repeat": the repeat check;
      "shadow": the shadow model's answers to the select questions. Absent on old lines = select. */
  kind?: "select" | "query" | "repeat" | "shadow";
  /** Shared by every line of one recall firing. */
  turnId?: string;
  at: string;
  bank: string;
  session?: string;
  queryHash: string;
  /** select: selected | none | fallback. query: chosen | skip | fallback. repeat: asked | not-asked |
      fallback. shadow: answered | fallback. */
  outcome: string;
  /** What fired the recall ("turn-start" | "reasoning" | "every-build"). */
  trigger?: string;
  reason?: string;
  status?: number | null;
  errorType?: string | null;
  model?: string | null;
  threshold: number;
  skipAbove?: number;
  elapsedMs?: number;
  requests?: number;
  inputTokens?: number;
  retries?: number;
  failedGroups?: number;
  unanswered?: number;
  state?: { hash: string; length: number; truncated: boolean };
  versions?: { questionHash: string; maxMemories: number; maxCandidates: number; poolMaxTokens: number; model: string };
  candidates: JevLoggedCandidate[];
  /** query: both orders' vectors as answered, and their average. */
  probabilities?: { forward: Record<string, number>; reversed: Record<string, number>; average: Record<string, number> };
  /** select: ids of the server's top recallTopK, what would have been injected without the gate. */
  counterfactual?: string[];
  /** repeat: pairs asked, pairs never asked (day or fact type differ), exact duplicates dropped. */
  pairs?: number;
  guarded?: number;
  duplicates?: number;
  repeats?: Array<{ id: string | null; of: string | null }>;
};

/** The versions block: a hash of the line's fixed question texts and the gate's shape. */
export function jevVersions(gate: ResolvedJevRecallGate, questionTexts: string[], model = gate.model) {
  return {
    questionHash: sha16(questionTexts.join("\n")),
    maxMemories: gate.maxMemories,
    maxCandidates: gate.maxCandidates,
    poolMaxTokens: gate.poolMaxTokens,
    model,
  };
}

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
